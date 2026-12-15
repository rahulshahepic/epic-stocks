const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const Evidence = require('./browser-evidence.cjs')

function setup(t, phase) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-check-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const reporter = new Evidence(phase, root)
  const dir = phase === 'normal' ? path.join(reporter.dir, 'case') : reporter.dir
  fs.mkdirSync(dir, { recursive: true })
  const capture = name => fs.copyFileSync(
    path.join(__dirname, '../screenshots/mcp-apps-retirement-light-desktop.png'),
    path.join(dir, name + '.png'))
  const attempt = (file, status, retry = 0) => reporter.onTestEnd(
    { location: { file, line: 1 }, id: 'fixture', title: 'fixture' },
    { status, retry, duration: 10, error: 'sensitive', stdout: ['sensitive'] })
  const log = () => fs.readFileSync(path.join(root, 'browser-evidence', phase + '.json'), 'utf8')
  return { reporter, capture, attempt, dir, log }
}

for (const [phase, count] of Object.entries({ normal: 61, cards: 9, staging: 15, reporting: 0 })) {
  test(phase + ' validates fresh outputs and retains sanitized retry history', t => {
    const { reporter, capture, attempt, log } = setup(t, phase)
    reporter.onBegin()
    assert.equal(new Set(Evidence.expected[phase]).size, count)
    Evidence.expected[phase].forEach(capture)
    if (phase === 'normal') attempt('reporting.spec.ts', 'skipped')
    attempt('case.spec.ts', 'failed')
    attempt('case.spec.ts', 'passed', 1)
    assert.equal(reporter.onEnd(), undefined)
    assert.doesNotMatch(log(), /sensitive/)
    assert.deepEqual(JSON.parse(log()).attempts.slice(-2).map(a => a.status), ['failed', 'passed'])
  })
}

test('tracked image, missing sibling and truncated capture cannot satisfy a glob', t => {
  const { reporter, capture, attempt, dir, log } = setup(t, 'cards')
  capture('mcp-apps-retirement-light-desktop')
  reporter.onBegin()
  Evidence.expected.cards.filter(n => !n.endsWith('-desktop')).forEach(capture)
  fs.writeFileSync(path.join(dir, 'settings-dark-mobile.png'), 'broken')
  attempt('screenshots.spec.ts', 'passed')
  assert.equal(reporter.onEnd().status, 'failed')
  assert.deepEqual(JSON.parse(log()).missing.sort(), [
    'mcp-apps-retirement-comparison-light-desktop.png', 'mcp-apps-retirement-dark-desktop.png',
    'mcp-apps-retirement-light-desktop.png', 'settings-dark-mobile.png',
  ])
})

test('a skipped dedicated report fails even with a passing sibling', t => {
  const { reporter, attempt } = setup(t, 'reporting')
  reporter.onBegin()
  attempt('reporting.spec.ts', 'skipped')
  attempt('other.spec.ts', 'passed')
  assert.equal(reporter.onEnd().status, 'failed')
})

test('normal suite refuses unexpected skips even with complete captures', t => {
  const { reporter, attempt, capture } = setup(t, 'normal')
  reporter.onBegin()
  Evidence.expected.normal.forEach(capture)
  attempt('staging-mcp.spec.ts', 'skipped')
  attempt('other.spec.ts', 'passed')
  assert.equal(reporter.onEnd().status, 'failed')
})
