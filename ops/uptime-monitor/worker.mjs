const CHECK_INTERVAL_MS = 2 * 60_000
const NOTIFICATION_TTL_MS = 23 * 60 * 60_000
const MAX_PROBE_BYTES = 1_024
const USER_AGENT = 'EpicStocksReadinessMonitor/1.0'
const HOSTS = {
  staging: 'https://staging.epic-stocks.com',
  production: 'https://epic-stocks.com',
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

export function observe(state, healthy, slot, monitorEnvironment) {
  if (state && slot <= state.slot) return state
  const consecutive = state?.slot === slot - 1 && state.sample === healthy
  const result = { ...state, slot, sample: healthy, streak: consecutive ? 2 : 1 }
  // A monitor starting during an outage still sends an alert after two failures.
  const previous = state?.healthy ?? true
  if (result.streak === 2 && previous !== healthy) {
    result.healthy = healthy
    result.pending = { healthy, slot, key: `epic-stocks/${monitorEnvironment}/database-ready/${slot}` }
  }
  return result
}

async function sendNotice(env, notice) {
  const event = notice.healthy ? 'Recovered' : 'Unavailable'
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
      subject: `[${env.MONITOR_ENV}] Epic Stocks database readiness: ${event}`,
      text: `${HOSTS[env.MONITOR_ENV]}/api/health?check=database\nDatabase readiness: ${event.toLowerCase()}.`,
    }),
  })
  await response.body?.cancel()
  if (!response.ok) throw new Error(`Notification rejected (HTTP ${response.status})`)
}

export async function runCheck(storage, slot, monitorEnvironment, check, notify, expired = console.error) {
  let state = await storage.get('readiness')
  async function flushNotice() {
    if (!state?.pending) return
    if ((slot - state.pending.slot) * CHECK_INTERVAL_MS >= NOTIFICATION_TTL_MS) {
      expired('Database readiness notification expired before delivery')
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
  state = observe(state, await check(), slot, monitorEnvironment)
  await storage.put('readiness', state)
  await flushNotice()
}

export class ReadinessMonitor {
  constructor(ctx, env) {
    this.storage = ctx.storage
    this.env = env
    this.queue = Promise.resolve()
  }

  async fetch(request) {
    const slot = Number(new URL(request.url).pathname.slice(1))
    const env = this.env
    if (!Number.isSafeInteger(slot) || slot <= 0 || !Object.hasOwn(HOSTS, env.MONITOR_ENV)) {
      return new Response(null, { status: 400 })
    }
    if (!env.RESEND_API_KEY || !env.ALERT_FROM || !env.ALERT_TO) {
      return new Response(null, { status: 503 })
    }

    // The object may interleave requests while awaiting external fetches.
    const run = this.queue.then(() => runCheck(
      this.storage,
      slot,
      env.MONITOR_ENV,
      () => probe(`${HOSTS[env.MONITOR_ENV]}/api/health?check=database`),
      notice => sendNotice(env, notice),
    ))
    this.queue = run.catch(() => {})
    try {
      await run
      return new Response(null, { status: 204 })
    } catch {
      console.error('Database readiness monitor failed to complete')
      return new Response(null, { status: 503 })
    }
  }
}

export default {
  async scheduled(controller, env) {
    const slot = Math.floor(controller.scheduledTime / CHECK_INTERVAL_MS)
    const monitor = env.READINESS_MONITOR.getByName('database-readiness')
    const result = await monitor.fetch(`https://monitor.invalid/${slot}`)
    if (!result.ok) throw new Error(`Database readiness monitor failed (HTTP ${result.status})`)
  },
}
