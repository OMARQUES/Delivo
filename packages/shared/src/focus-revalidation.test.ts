import { describe, expect, it, vi } from 'vitest'
import { installFocusRevalidation } from './focus-revalidation'

type Target = {
  addEventListener: (type: string, listener: EventListener) => void
  removeEventListener: (type: string, listener: EventListener) => void
}

describe('installFocusRevalidation', () => {
  it('refreshes once when window focuses or document becomes visible', async () => {
    const listeners = new Map<string, EventListener>()
    const target: Target = {
      addEventListener: (type, listener) => { listeners.set(type, listener) },
      removeEventListener: (type) => { listeners.delete(type) },
    }
    const refresh = vi.fn()
    let visible = false
    const dispose = installFocusRevalidation(refresh, target, () => visible)

    listeners.get('focus')?.(new Event('focus'))
    listeners.get('visibilitychange')?.(new Event('visibilitychange'))
    expect(refresh).toHaveBeenCalledTimes(0)
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)

    visible = true
    listeners.get('visibilitychange')?.(new Event('visibilitychange'))
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(2)

    dispose()
    expect(listeners.size).toBe(0)
  })
})
