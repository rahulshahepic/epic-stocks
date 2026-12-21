import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useLayoutEffect } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { waitFor } from '@testing-library/react'
import { resetConfigCache, useConfig } from '../scaffold/hooks/useConfig.ts'

const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
let previousActEnvironment: boolean | undefined
let root: Root | null = null
let host: HTMLDivElement

beforeEach(() => {
  resetConfigCache()
  // Real scheduling: passive effects must run in a later task than the commit,
  // as they do in the browser, so the fetch can resolve between the two.
  previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = false
  host = document.createElement('div')
  document.body.appendChild(host)
})

afterEach(() => {
  root?.unmount()
  root = null
  host.remove()
  actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  vi.restoreAllMocks()
  resetConfigCache()
})

function Probe({ id }: { id: string }) {
  const config = useConfig()
  return <p data-testid={id}>{config ? `ready:${String(config.epic_mode)}` : 'loading'}</p>
}

function ResolveDuringCommit({ resolve }: { resolve: () => void }) {
  useLayoutEffect(resolve, [resolve])
  return null
}

it('a consumer that renders before the config arrives and subscribes after it still receives it', async () => {
  let respond: (response: Response) => void = () => {}
  vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise(resolve => { respond = resolve }))
  const send = () => respond(new Response(JSON.stringify({ epic_mode: true }), { headers: { 'Content-Type': 'application/json' } }))

  // A first consumer starts the shared request, as the sign-in page does.
  root = createRoot(host)
  root.render(<Probe id="first" />)
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce())

  // The next screen renders a new consumer while the request is in flight; the
  // response lands after that commit but before the consumer's passive effect.
  root.render(<><Probe id="first" /><Probe id="late" /><ResolveDuringCommit resolve={send} /></>)

  await waitFor(() => expect(host.querySelector('[data-testid="late"]')?.textContent).toBe('ready:true'))
  expect(host.querySelector('[data-testid="first"]')?.textContent).toBe('ready:true')
  expect(globalThis.fetch).toHaveBeenCalledOnce()
})

it('uses the cached config without requesting it again', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ epic_mode: false })))
  root = createRoot(host)
  root.render(<Probe id="first" />)
  await waitFor(() => expect(host.textContent).toBe('ready:false'))
  root.render(<><Probe id="first" /><Probe id="second" /></>)
  await waitFor(() => expect(host.querySelector('[data-testid="second"]')?.textContent).toBe('ready:false'))
  expect(globalThis.fetch).toHaveBeenCalledOnce()
})
