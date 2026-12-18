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
  const seed = (ids, sha = process.env.GITHUB_SHA) => {
    const output = path.join(root, 'browser-evidence')
    fs.mkdirSync(output, { recursive: true })
    fs.writeFileSync(path.join(output, 'normal.json'), JSON.stringify({
      phase: 'normal', sha, attempts: ids.map(id => ({ id, deferredTo: phase })),
    }))
  }
  if (phase !== 'normal') seed(['fixture'])
  const capture = name => fs.copyFileSync(
    path.join(__dirname, '../screenshots/mcp-apps-retirement-light-desktop.png'),
    path.join(dir, name + '.png'))
  const attempt = (file, status, retry = 0) => reporter.onTestEnd(
    { location: { file, line: 1 }, id: 'fixture', title: 'fixture' },
    { status, retry, duration: 10, error: 'sensitive', stdout: ['sensitive'] })
  const log = () => fs.readFileSync(path.join(root, 'browser-evidence', phase + '.json'), 'utf8')
  return { reporter, capture, attempt, dir, log, seed }
}

for (const [phase, count] of Object.entries({ normal: 107, cards: 9, staging: 21, reporting: 0 })) {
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

test('normal run maps required skips without uploading test titles', t => {
  const { reporter, attempt, capture, log } = setup(t, 'normal')
  reporter.onBegin()
  Evidence.expected.normal.forEach(capture)
  for (const [file, title] of [
    ['screenshots.spec.ts', 'MCP Apps retirement card - comparison - light - desktop'],
    ['screenshots.spec.ts', 'settings page - dark - mobile'],
    ['screenshots.spec.ts', 'dashboard - dark - mobile'],
    ['staging-mcp.spec.ts', 'staging fake account and MCP setup light desktop'],
    ['staging-mcp.spec.ts', 'mobile fictional workspace persists edits and confirms profile changes'],
    ['staging-mcp.spec.ts', 'staging review browser pairing light'],
    ['staging-mcp.spec.ts', 'staging review browser pairing dark'],
    ['staging-mcp.spec.ts', 'staging admin review consent light mobile'],
    ['staging-mcp.spec.ts', 'staging admin review consent dark desktop'],
    ['reporting.spec.ts', 'private report'],
    ['submission-demo.spec.ts', 'capture fictional website walkthrough'],
  ]) {
    reporter.onTestEnd({ location: { file, line: 2 }, id: file, title }, { status: 'skipped' })
  }
  attempt('case.spec.ts', 'passed')
  assert.equal(reporter.onEnd(), undefined)
  assert.deepEqual(JSON.parse(log()).attempts.map(a => a.deferredTo),
    ['cards', 'cards', undefined, 'staging', 'staging', 'staging', 'staging', 'staging', 'staging', 'reporting', undefined, undefined])
  assert.doesNotMatch(log(), /private report/)
})

for (const phase of ['cards', 'staging', 'reporting']) {
  test(phase + ' rejects an omitted case despite fresh screenshots and a passing sibling', t => {
    const { reporter, attempt, capture, log, seed } = setup(t, phase)
    seed(['fixture', 'omitted'])
    reporter.onBegin()
    Evidence.expected[phase].forEach(capture)
    attempt('case.spec.ts', 'passed')
    assert.equal(reporter.onEnd().status, 'failed')
    assert.match(JSON.parse(log()).errors.join(), /omitted/)
  })
}

for (const reason of ['missing', 'stale', 'empty', 'malformed']) {
  test('reporting rejects ' + reason + ' normal evidence and retains attempts', t => {
    const { reporter, attempt, seed, log } = setup(t, 'reporting')
    const file = path.join(reporter.root, 'browser-evidence', 'normal.json')
    if (reason === 'missing') fs.unlinkSync(file)
    if (reason === 'stale') seed(['fixture'], 'old-build')
    if (reason === 'empty') seed([])
    if (reason === 'malformed') fs.writeFileSync(file, 'sensitive')
    reporter.onBegin()
    attempt('reporting.spec.ts', 'passed')
    assert.equal(reporter.onEnd().status, 'failed')
    assert.equal(JSON.parse(log()).attempts.length, 1)
    assert.doesNotMatch(log(), /sensitive/)
  })
}

test('a later failed attempt supersedes an earlier pass for the same ID', t => {
  const { reporter, attempt, log } = setup(t, 'reporting')
  reporter.onBegin()
  attempt('reporting.spec.ts', 'passed')
  attempt('reporting.spec.ts', 'failed', 1)
  assert.equal(reporter.onEnd().status, 'failed')
  assert.match(JSON.parse(log()).errors.join(), /Deferred test did not pass/)
})

test('staging browser pairing requires both fresh mobile captures and deferred tests', t => {
  const { reporter, capture, seed, log } = setup(t, 'staging')
  const light = 'staging-review-pair-light-mobile'
  const dark = 'staging-review-pair-dark-mobile'
  assert.ok(Evidence.expected.staging.includes(light))
  assert.ok(Evidence.expected.staging.includes(dark))
  const ids = ['review-pair-light', 'review-pair-dark']
  seed(ids)
  capture(light) // A tracked light screenshot must not count as a new capture.
  reporter.onBegin()
  Evidence.expected.staging.filter(name => name !== light && name !== dark).forEach(capture)
  reporter.onTestEnd({ location: { file: 'staging-mcp.spec.ts', line: 126 }, id: ids[0] },
    { status: 'passed' })
  assert.equal(reporter.onEnd().status, 'failed')
  assert.deepEqual(JSON.parse(log()).missing.sort(), [dark + '.png', light + '.png'])
  assert.ok(JSON.parse(log()).errors.includes('Deferred test did not pass in staging: ' + ids[1]))
})
