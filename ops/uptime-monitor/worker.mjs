const CHECK_INTERVAL_MS = 2 * 60_000
const NOTIFICATION_TTL_MS = 23 * 60 * 60_000
const MAX_PROBE_BYTES = 1_024
const USER_AGENT = 'EpicStocksReadinessMonitor/1.0'
const HOSTS = {
  staging: 'https://staging.epic-stocks.com',
  production: 'https://epic-stocks.com',
}
const HEARTBEAT_HOSTS = {
  staging: 'staging-status-signals.epic-stocks.com',
  production: 'status-signals.epic-stocks.com',
}
const HEARTBEATS = {
  scheduler: { title: 'scheduled jobs', key: 'HEARTBEAT_SCHEDULER_KEY', maxAge: 35 * 60 },
  backup: { title: 'anchored off-site backup', key: 'HEARTBEAT_BACKUP_KEY', maxAge: 26 * 60 * 60 },
}
const hex = value => Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16))

async function acceptHeartbeat(request, env) {
  const url = new URL(request.url)
  const match = /^\/v1\/heartbeat\/(scheduler|backup)$/.exec(url.pathname)
  if (!match || url.search || url.protocol !== 'https:' || url.host !== HEARTBEAT_HOSTS[env.MONITOR_ENV]) {
    return new Response(null, { status: 404 })
  }
  const bodyLength = request.headers.get('Content-Length')
  if (request.method !== 'POST' || (bodyLength !== null && bodyLength !== '0')) {
    return new Response(null, { status: 400 })
  }
  const signal = match[1]
  const secret = env[HEARTBEATS[signal].key] ?? ''
  if (!/^[a-f0-9]{64}$/.test(secret)) return new Response(null, { status: 404 })
  const timestamp = request.headers.get('X-Epic-Heartbeat-Timestamp') ?? ''
  const signature = request.headers.get('X-Epic-Heartbeat-Signature') ?? ''
  if (!/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) {
    return new Response(null, { status: 401 })
  }
  const age = Math.floor(Date.now() / 1000) - Number(timestamp)
  if (age < -120 || age > 300) return new Response(null, { status: 401 })
  const algorithm = { name: 'HMAC', hash: 'SHA-256' }
  const key = await crypto.subtle.importKey('raw', hex(secret), algorithm, false, ['verify'])
  const message = new TextEncoder().encode(`epic-stocks/v1/${env.MONITOR_ENV}/${signal}/${timestamp}`)
  if (!await crypto.subtle.verify(algorithm, key, hex(signature), message)) {
    return new Response(null, { status: 401 })
  }
  const monitor = env.READINESS_MONITOR.getByName(signal)
  return monitor.fetch(`https://monitor.invalid/${signal}/${timestamp}`, { method: 'POST' })
}

export async function probe(url, request = fetch) {
  try {
    const response = await request(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(8_000),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': USER_AGENT },
    })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      return false
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let size = 0
    let body = ''
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_PROBE_BYTES) return false
        body += decoder.decode(value, { stream: true })
      }
      const parsed = JSON.parse(body + decoder.decode())
      return parsed?.status === 'ok' && parsed.check === 'database'
    } finally {
      await reader.cancel()
    }
  } catch {
    return false
  }
}

export function observe(state, healthy, slot, monitorEnvironment, signal = 'database-ready') {
  if (state && slot <= state.slot) return state
  const consecutive = state?.slot === slot - 1 && state.sample === healthy
  const result = { ...state, slot, sample: healthy, streak: consecutive ? 2 : 1 }
  // A monitor starting during an outage still sends an alert after two failures.
  const previous = state?.healthy ?? true
  if (result.streak === 2 && previous !== healthy) {
    result.healthy = healthy
    result.pending = { healthy, slot, key: `epic-stocks/${monitorEnvironment}/${signal}/${slot}` }
  }
  return result
}

async function sendNotice(env, notice, signal) {
  const event = notice.healthy ? 'Recovered' : 'Unavailable'
  const heartbeat = HEARTBEATS[signal]
  const label = heartbeat?.title ?? 'database readiness'
  const detail = heartbeat
    ? (notice.healthy ? 'A fresh success receipt arrived.' : `No fresh success receipt within ${heartbeat.maxAge / 60} minutes.`)
    : `${HOSTS[env.MONITOR_ENV]}/api/health?check=database\nDatabase readiness: ${event.toLowerCase()}.`
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8_000),
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
      'Idempotency-Key': notice.key,
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({
      from: env.ALERT_FROM,
      to: [env.ALERT_TO],
      subject: `[${env.MONITOR_ENV}] Epic Stocks ${label}: ${event}`,
      text: detail,
    }),
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error(`Notification rejected (HTTP ${response.status})`)
}

export async function runCheck(storage, slot, monitorEnvironment, check, notify, expired = console.error, signal = 'database-ready') {
  let state = await storage.get('readiness')
  async function flushNotice() {
    if (!state?.pending) return
    if ((slot - state.pending.slot) * CHECK_INTERVAL_MS >= NOTIFICATION_TTL_MS) {
      expired(`Monitor notification expired before delivery (${signal})`)
    } else {
      await notify(state.pending)
    }
    const { pending, ...sent } = state
    await storage.put('readiness', sent)
    state = sent
  }

  // Persist transitions before sending so an interrupted run retries with the
  // same provider idempotency key. Send in order before applying newer samples.
  await flushNotice()
  if (state && slot <= state.slot) return
  state = observe(state, await check(), slot, monitorEnvironment, signal)
  await storage.put('readiness', state)
  await flushNotice()
}

async function heartbeatHealthy(storage, slot, maxAge) {
  const now = slot * CHECK_INTERVAL_MS / 1000
  const latest = await storage.get('lastSuccess')
  if (latest !== undefined) return now - latest < maxAge
  const armed = await storage.get('armed')
  if (armed !== undefined) return now - armed < maxAge
  await storage.put('armed', now)
  return true
}

export class ReadinessMonitor {
  constructor(ctx, env) {
    this.storage = ctx.storage
    this.env = env
    this.queue = Promise.resolve()
  }

  async fetch(request) {
    const [first, second] = new URL(request.url).pathname.slice(1).split('/')
    const signal = second === undefined ? 'database-ready' : first
    const slot = Number(second ?? first)
    const env = this.env
    const heartbeat = Object.hasOwn(HEARTBEATS, signal) ? HEARTBEATS[signal] : null
    if (!Number.isSafeInteger(slot) || slot <= 0 || !Object.hasOwn(HOSTS, env.MONITOR_ENV) ||
        (second !== undefined && !heartbeat)) {
      return new Response(null, { status: 400 })
    }
    const publish = request.method === 'POST'
    if (publish && !heartbeat) return new Response(null, { status: 400 })
    if (!publish && (!env.RESEND_API_KEY || !env.ALERT_FROM || !env.ALERT_TO)) {
      return new Response(null, { status: 503 })
    }

    // The object may interleave requests while awaiting external fetches.
    const run = this.queue.then(async () => {
      if (publish) {
        if (slot > (await this.storage.get('lastSuccess') ?? 0)) await this.storage.put('lastSuccess', slot)
        return
      }
      const check = heartbeat
        ? () => heartbeatHealthy(this.storage, slot, heartbeat.maxAge)
        : () => probe(`${HOSTS[env.MONITOR_ENV]}/api/health?check=database`)
      await runCheck(this.storage, slot, env.MONITOR_ENV, check, notice => sendNotice(env, notice, signal), console.error, signal)
    })
    this.queue = run.catch(() => {})
    try {
      await run
      return new Response(null, { status: 204 })
    } catch {
      console.error(`Monitor failed to complete (${signal})`)
      return new Response(null, { status: 503 })
    }
  }
}

export default {
  fetch: acceptHeartbeat,
  async scheduled(controller, env) {
    const slot = Math.floor(controller.scheduledTime / CHECK_INTERVAL_MS)
    const checks = [['database-readiness', `/${slot}`]]
    for (const [signal, heartbeat] of Object.entries(HEARTBEATS)) {
      if (env[heartbeat.key]) checks.push([signal, `/${signal}/${slot}`])
    }
    const results = await Promise.allSettled(checks.map(async ([name, path]) => {
      const monitor = env.READINESS_MONITOR.getByName(name)
      const response = await monitor.fetch(`https://monitor.invalid${path}`)
      if (!response.ok) throw new Error(`Monitor ${name} failed (HTTP ${response.status})`)
    }))
    const failure = results.find(result => result.status === 'rejected')
    if (failure) throw failure.reason
  },
}
