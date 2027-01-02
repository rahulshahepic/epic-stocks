import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { test } from 'node:test'
import worker, { probe, ReadinessMonitor, runCheck } from './worker.mjs'

function memoryStorage() {
  const values = new Map()
  return {
    get: async (key = 'readiness') => structuredClone(values.get(key)),
    put: async (key, next) => { values.set(key, structuredClone(next)) },
  }
}

test('public GET distinguishes healthy, db failure, old liveness, and malformed responses', async t => {
  const responses = {
    '/healthy': [200, '{"status":"ok","check":"database"}'],
    '/db-failure': [503, '{"status":"unready","check":"database"}'],
    '/liveness': [200, '{"status":"ok"}'],
    '/wrong-status': [200, '{"status":"unready","check":"database"}'],
    '/bad-json': [200, 'proxy error'],
    '/large': [200, ' '.repeat(1_024) + '{"status":"ok","check":"database"}'],
    '/redirect': [302, ''],
  }
  const userAgents = []
  const server = createServer((req, res) => {
    userAgents.push(req.headers['user-agent'])
    const [status, body] = responses[req.url]
    res.writeHead(status, { Location: '/healthy', 'Content-Type': 'application/json' })
    res.end(body)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  for (const path of Object.keys(responses)) {
    assert.equal(await probe(base + path), path === '/healthy', path)
  }
  assert.deepEqual(userAgents, Object.keys(responses).map(() => 'EpicStocksReadinessMonitor/1.0'))
  assert.equal(await probe(base, async () => { throw new Error('timeout') }), false)
})

test('external monitor independently alerts and recovers on fresh scheduler and backup receipts', async t => {
  const keys = { scheduler: 'ab'.repeat(32), backup: 'cd'.repeat(32) }
  const env = {
    MONITOR_ENV: 'staging',
    ALERT_FROM: 'monitor@example.test',
    ALERT_TO: 'fictional@example.test',
    RESEND_API_KEY: 'fake-mail-key',
    HEARTBEAT_SCHEDULER_KEY: keys.scheduler,
    HEARTBEAT_BACKUP_KEY: keys.backup,
  }
  const start = Math.floor(Date.parse('2027-01-02T02:20:00Z') / 120_000)
  let slot = start
  t.mock.method(Date, 'now', () => slot * 120_000)
  const objects = new Map()
  env.READINESS_MONITOR = {
    getByName(name) {
      if (!objects.has(name)) objects.set(name, new ReadinessMonitor({ storage: memoryStorage() }, env))
      return { fetch: (url, init) => objects.get(name).fetch(new Request(url, init)) }
    },
  }
  const mails = []
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://staging.epic-stocks.com/api/health?check=database') {
      return Response.json({ status: 'ok', check: 'database' })
    }
    assert.equal(url, 'https://api.resend.com/emails')
    mails.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'] })
    return new Response(null, { status: 204 })
  })
  function receive(signal, at = slot * 120, { environment = 'staging', key = keys[signal] } = {}) {
    const signature = createHmac('sha256', Buffer.from(key, 'hex'))
      .update(`epic-stocks/v1/${environment}/${signal}/${at}`).digest('hex')
    const request = new Request(`https://staging-status-signals.epic-stocks.com/v1/heartbeat/${signal}`, {
      method: 'POST',
      headers: { 'X-Epic-Heartbeat-Timestamp': at, 'X-Epic-Heartbeat-Signature': signature },
    })
    return worker.fetch(request, env)
  }
  const tick = () => worker.scheduled({ scheduledTime: slot * 120_000 }, env)
  assert.equal((await receive('scheduler', slot * 120, { environment: 'production' })).status, 401)
  assert.equal((await receive('backup', slot * 120, { key: keys.scheduler })).status, 401)
  assert.equal((await receive('scheduler', slot * 120 - 301)).status, 401)
  assert.equal((await receive('scheduler', slot * 120 + 121)).status, 401)
  assert.equal((await worker.fetch(new Request('https://staging-status-signals.epic-stocks.com/'), env)).status, 404)
  assert.equal((await receive('backup')).status, 204)
  await tick() // Start the grace period even if the scheduler never reports.
  slot += 18
  await tick()
  slot++
  await Promise.all([tick(), tick()])
  assert.deepEqual(mails.map(mail => mail.subject), ['[staging] Epic Stocks scheduled jobs: Unavailable'])
  assert.equal((await receive('scheduler')).status, 204)
  slot++
  assert.equal((await receive('scheduler', slot * 120 - 240)).status, 204)
  assert.equal(await objects.get('scheduler').storage.get('lastSuccess'), (slot - 1) * 120)
  await tick()
  slot++
  await tick()
  assert.equal(mails.at(-1).subject, '[staging] Epic Stocks scheduled jobs: Recovered')
  slot = start + 780
  await receive('scheduler')
  await tick()
  slot++
  await tick()
  assert.equal(mails.at(-1).subject, '[staging] Epic Stocks anchored off-site backup: Unavailable')
  assert.equal((await receive('backup')).status, 204)
  slot++
  await tick()
  slot++
  await tick()
  assert.equal(mails.at(-1).subject, '[staging] Epic Stocks anchored off-site backup: Recovered')
  assert.equal(mails.length, 4)
  assert.equal(new Set(mails.map(mail => mail.key)).size, 4)
  assert.ok(mails.every(mail => mail.to[0] === env.ALERT_TO))
  assert.ok(fetch.mock.calls.some(call => String(call.arguments[0]).includes('check=database')))
})

test('requires consecutive samples and produces one outage and one recovery', async () => {
  const storage = memoryStorage()
  const notices = []
  for (const [slot, healthy] of [[10, false], [12, false], [13, true], [14, false], [15, false],
    [15, false], [14, false], [16, false], [17, true], [18, true], [19, true]]) {
    await runCheck(storage, slot, 'staging', async () => healthy, async notice => notices.push(notice))
  }
  assert.deepEqual(notices.map(({ slot, healthy }) => [slot, healthy]), [[15, false], [18, true]])
})

test('retries an interrupted notification with the same provider key', async () => {
  const storage = memoryStorage()
  const attempts = []
  const sent = new Map()
  const notify = async notice => {
    attempts.push(notice.key)
    if (!sent.has(notice.key)) {
      sent.set(notice.key, notice.healthy)
      if (attempts.length === 1) throw new Error('connection lost after provider accepted')
    }
  }
  const check = (slot, healthy) => runCheck(storage, slot, 'staging', async () => healthy, notify)
  await check(10, false)
  await assert.rejects(check(11, false))
  await check(12, true)
  await check(13, true)
  assert.deepEqual([...sent.values()], [false, true])
  assert.equal(attempts.length, 3)
  assert.equal(attempts[0], attempts[1])
  assert.equal((await storage.get()).pending, undefined)
})

test('drops retry after 23 hours without reusing an expired delivery key', async () => {
  const storage = memoryStorage()
  const check = (slot, notify, expired) => runCheck(storage, slot, 'staging', async () => false, notify, expired)
  await check(10, async () => assert.fail('unexpected notice'))
  await assert.rejects(check(11, async () => { throw new Error('provider unavailable') }))
  let expired = 0
  await check(11 + 23 * 30, async () => assert.fail('late email'), () => { expired++ })
  assert.equal(expired, 1)
  assert.equal((await storage.get()).pending, undefined)
})

test('scheduled entry point and durable object send only to the configured fictional recipient', async t => {
  const target = 'https://staging.epic-stocks.com/api/health?check=database'
  const deliveries = []
  let healthy = false
  const env = {
    MONITOR_ENV: 'staging',
    ALERT_FROM: 'monitor@example.test',
    ALERT_TO: 'test-mailbox@example.test',
    RESEND_API_KEY: 'test-key',
  }
  const testFetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(new Headers(init.headers).get('user-agent'), 'EpicStocksReadinessMonitor/1.0')
    if (url === target) {
      return healthy ? Response.json({ status: 'ok', check: 'database' }) : new Response(null, { status: 503 })
    }
    assert.equal(url, 'https://api.resend.com/emails')
    deliveries.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'] })
    return Response.json({ id: 'synthetic-id' })
  })
  const monitor = new ReadinessMonitor({ storage: memoryStorage() }, env)
  env.READINESS_MONITOR = {
    getByName(name) {
      assert.equal(name, 'database-readiness')
      return { fetch: url => monitor.fetch(new Request(url)) }
    },
  }
  const run = slot => worker.scheduled({ scheduledTime: slot * 120_000 }, env)
  await run(10)
  await Promise.all([run(11), run(11)])
  await run(12)
  healthy = true
  await run(13)
  await run(14)
  await run(15)
  assert.deepEqual(deliveries.map(mail => mail.subject), [
    '[staging] Epic Stocks database readiness: Unavailable',
    '[staging] Epic Stocks database readiness: Recovered',
  ])
  for (const mail of deliveries) {
    assert.deepEqual(mail.to, ['test-mailbox@example.test'])
    assert.ok(mail.text.includes(target))
    assert.match(mail.key, /^epic-stocks\/staging\/database-ready\//)
  }
  assert.equal(testFetch.mock.callCount(), 8)
  delete env.ALERT_TO
  await assert.rejects(run(16), /503/)
  assert.equal(testFetch.mock.callCount(), 8)
})
