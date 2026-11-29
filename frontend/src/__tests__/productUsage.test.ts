import { afterEach, expect, it, vi } from 'vitest'
import { accountUsage, publicUsage } from '../app/productUsage.ts'

afterEach(() => vi.unstubAllGlobals())

it('emits only fixed labels and omits credentials from anonymous counts', () => {
  const send = vi.fn().mockResolvedValue(new Response(null, { status: 204 }))
  vi.stubGlobal('fetch', send)
  publicUsage('demo_explored')
  accountUsage('retirement')
  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[0][0]).toMatch(/\/api\/product-usage\/public$/)
  expect(send.mock.calls[0][1]).toMatchObject({
    body: '{"event":"demo_explored"}',
    credentials: 'omit',
    keepalive: true,
  })
  expect(send.mock.calls[1][0]).toMatch(/\/api\/product-usage\/account$/)
  expect(send.mock.calls[1][1].body).toBe('{"job":"retirement"}')
})

it('honors both browser privacy signals', () => {
  const send = vi.fn()
  vi.stubGlobal('fetch', send)
  for (const navigator of [{ doNotTrack: '1' }, { globalPrivacyControl: true }]) {
    vi.stubGlobal('navigator', navigator)
    publicUsage('preview_load')
    accountUsage('retirement')
  }
  expect(send).not.toHaveBeenCalled()
})
