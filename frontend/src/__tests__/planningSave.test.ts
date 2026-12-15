import { describe, expect, it, vi } from 'vitest'
import { finishPlanningSave, type PlanningSave } from '../app/hooks/planningSave.ts'

describe('finishPlanningSave', () => {
  it('waits for all outstanding writes and prevents navigation if any current save failed', async () => {
    const saved = vi.fn(async () => true)
    const failed = vi.fn(async () => false)
    expect(await finishPlanningSave({ current: saved }, { current: failed }, { current: null })).toBe(false)
    expect(saved).toHaveBeenCalledOnce()
    expect(failed).toHaveBeenCalledOnce()
  })

  it('does not navigate on an obsolete save result if an edit queued a new write', async () => {
    let settle!: (result: boolean) => void
    const initial = vi.fn(() => new Promise<boolean>(resolve => { settle = resolve }))
    const newest = vi.fn(async () => false)
    const ref: { current: PlanningSave | null } = { current: initial }
    const result = finishPlanningSave(ref)
    ref.current = newest
    settle(true)
    expect(await result).toBe(false)
    expect(initial).toHaveBeenCalledOnce()
    expect(newest).toHaveBeenCalledOnce()
  })

  it('allows navigation when a new successful write supersedes a failed one', async () => {
    const ref: { current: PlanningSave | null } = { current: null }
    const retry = vi.fn(async () => true)
    ref.current = async () => { ref.current = retry; return false }
    expect(await finishPlanningSave(ref)).toBe(true)
    expect(retry).toHaveBeenCalledOnce()
    expect(await finishPlanningSave({ current: null })).toBe(true)
  })
})
