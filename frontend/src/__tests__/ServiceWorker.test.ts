/**
 * The service worker's fetch branch, exercised directly: public/sw.js is
 * evaluated with stubbed worker globals and synthetic fetch events are
 * dispatched at the registered handler.
 *
 * The property that matters is the one that broke OAuth in production
 * topology: only GET navigations are intercepted (network-first, cached
 * shell offline). A form POST is also a navigation, and re-fetching one
 * inside the worker swallows the server's redirect — the consent form
 * posts and expects a 302 to the assistant's callback — so POST
 * navigations and every non-navigation request must pass through
 * untouched. A browser run cannot prove the negative (an intercepted
 * POST still "works" until the redirect vanishes), so it is pinned here.
 */
import { describe, expect, it, vi } from 'vitest'
import swSource from '../../public/sw.js?raw'

type FetchHandler = (event: unknown) => void

function loadWorker(fetchImpl: (request: unknown) => Promise<unknown>) {
  const handlers = new Map<string, FetchHandler>()
  const cachedShell = { sentinel: 'cached-index' }
  const cachesStub = {
    keys: () => Promise.resolve([]),
    delete: () => Promise.resolve(true),
    match: vi.fn((path: string) =>
      Promise.resolve(path === '/index.html' ? cachedShell : undefined)),
  }
  const selfStub = {
    addEventListener: (type: string, handler: FetchHandler) => handlers.set(type, handler),
    skipWaiting: () => Promise.resolve(),
    clients: { claim: () => Promise.resolve() },
    registration: { showNotification: () => Promise.resolve() },
    location: { origin: 'http://localhost' },
  }
  const clientsStub = {
    matchAll: () => Promise.resolve([]),
    openWindow: () => Promise.resolve(),
  }
  // The worker source only touches self, caches, fetch and clients as
  // free variables, so it can run in an ordinary function scope.
  const evaluate = new Function('self', 'caches', 'fetch', 'clients', swSource as string)
  evaluate(selfStub, cachesStub, fetchImpl, clientsStub)
  const fetchHandler = handlers.get('fetch')
  if (!fetchHandler) throw new Error('sw.js registered no fetch handler')
  return { fetchHandler, cachesStub, cachedShell }
}

function fetchEvent(mode: string, method: string) {
  const respondWith = vi.fn()
  const event = {
    request: { mode, method, url: 'http://localhost/oauth/authorize' },
    respondWith,
  }
  return { event, respondWith }
}

describe('service worker fetch handling (public/sw.js)', () => {
  it('intercepts a GET navigation, network-first', async () => {
    const live = { sentinel: 'live-page' }
    const { fetchHandler } = loadWorker(() => Promise.resolve(live))
    const { event, respondWith } = fetchEvent('navigate', 'GET')
    fetchHandler(event)
    expect(respondWith).toHaveBeenCalledTimes(1)
    await expect(respondWith.mock.calls[0][0]).resolves.toBe(live)
  })

  it('falls back to the cached shell when a GET navigation fails', async () => {
    const { fetchHandler, cachesStub, cachedShell } = loadWorker(() =>
      Promise.reject(new Error('offline')))
    const { event, respondWith } = fetchEvent('navigate', 'GET')
    fetchHandler(event)
    await expect(respondWith.mock.calls[0][0]).resolves.toBe(cachedShell)
    expect(cachesStub.match).toHaveBeenCalledWith('/index.html')
  })

  it('never intercepts a POST navigation (the OAuth consent form)', () => {
    const { fetchHandler } = loadWorker(() => Promise.resolve({}))
    const { event, respondWith } = fetchEvent('navigate', 'POST')
    fetchHandler(event)
    expect(respondWith).not.toHaveBeenCalled()
  })

  it('never intercepts non-navigation requests of any method', () => {
    const { fetchHandler } = loadWorker(() => Promise.resolve({}))
    for (const method of ['GET', 'POST']) {
      const { event, respondWith } = fetchEvent('cors', method)
      fetchHandler(event)
      expect(respondWith).not.toHaveBeenCalled()
    }
  })
})
