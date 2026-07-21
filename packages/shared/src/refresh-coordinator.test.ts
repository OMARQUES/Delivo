import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAdaptiveRefresh,
  type AdaptiveRefreshTarget,
  type PushHealthState,
} from './refresh-coordinator'

type Listeners = Record<string, Set<EventListener>>

function fakeTarget() {
  const listeners: Listeners = { focus: new Set(), visibilitychange: new Set() }
  const target: AdaptiveRefreshTarget = {
    addEventListener: (type, listener) => { listeners[type]!.add(listener) },
    removeEventListener: (type, listener) => { listeners[type]!.delete(listener) },
  }
  const dispatch = (type: 'focus' | 'visibilitychange') => {
    for (const listener of [...listeners[type]!]) listener(new Event(type))
  }
  const count = (type: 'focus' | 'visibilitychange') => listeners[type]!.size
  return { target, dispatch, count }
}

/** A load function whose completion the test controls, tracking generation staleness. */
function controllableLoad() {
  const calls: { settle: () => void; wasStale: () => boolean }[] = []
  const committed: number[] = []
  let n = 0
  const load = (ctx: { isStale: () => boolean }) => {
    const id = ++n
    return new Promise<void>((resolve) => {
      calls.push({
        settle: () => {
          if (!ctx.isStale()) committed.push(id)
          resolve()
        },
        wasStale: () => ctx.isStale(),
      })
    })
  }
  return { load, calls, committed }
}

describe('createAdaptiveRefresh', () => {
  beforeEach(() => vi.useRealTimers())
  afterEach(() => vi.useRealTimers())

  const base = {
    intervalMs: 60_000,
    pollingEnabled: true,
    pushHealth: (): PushHealthState => 'unknown',
  }

  it('runs one initial load on start and schedules no timer while health is unknown', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({ ...base, load, target: fakeTarget().target, isVisible: () => true })
    await controller.start()
    expect(load).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('polls once per interval only while push is unhealthy and the page is visible', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => 'unhealthy',
    })
    await controller.start()
    expect(load).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(load).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(load).toHaveBeenCalledTimes(3)
    controller.dispose()
  })

  it('never polls a hidden page even when push is unhealthy', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => false, pushHealth: () => 'unhealthy',
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('never starts a timer when polling is hard-off, even while unhealthy and visible', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({
      ...base, load, pollingEnabled: false, target: fakeTarget().target, isVisible: () => true, pushHealth: () => 'unhealthy',
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(1)
    controller.dispose()
  })

  it('stops polling as soon as push becomes healthy', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    let health: PushHealthState = 'unhealthy'
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => health,
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(load).toHaveBeenCalledTimes(2)
    health = 'healthy'
    controller.syncHealth()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('restarts polling when push health degrades after being healthy', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => {})
    let health: PushHealthState = 'healthy'
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => health,
    })
    await controller.start()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(1)
    health = 'unhealthy'
    controller.syncHealth()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(load).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('performs exactly one immediate revalidation when a hidden page becomes visible', async () => {
    const { target, dispatch } = fakeTarget()
    const load = vi.fn(async () => {})
    let visible = false
    const controller = createAdaptiveRefresh({
      ...base, load, target, isVisible: () => visible, pushHealth: () => 'unhealthy',
    })
    await controller.start()
    expect(load).toHaveBeenCalledTimes(1)
    visible = true
    dispatch('visibilitychange')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('coalesces focus and visibility in the same event turn into one revalidation', async () => {
    const { target, dispatch } = fakeTarget()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({
      ...base, load, target, isVisible: () => true, pushHealth: () => 'healthy',
    })
    await controller.start()
    expect(load).toHaveBeenCalledTimes(1)
    dispatch('focus')
    dispatch('visibilitychange')
    await Promise.resolve()
    await Promise.resolve()
    expect(load).toHaveBeenCalledTimes(2)
    controller.dispose()
  })

  it('keeps at most one in-flight load and one trailing load under a burst', async () => {
    const { load, calls } = controllableLoad()
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => 'healthy',
    })
    void controller.start()
    await Promise.resolve()
    expect(calls.length).toBe(1)
    void controller.refresh()
    void controller.refresh()
    void controller.refresh()
    await Promise.resolve()
    expect(calls.length).toBe(1)
    calls[0]!.settle()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.length).toBe(2)
    calls[1]!.settle()
    await Promise.resolve()
    await Promise.resolve()
    expect(calls.length).toBe(2)
    controller.dispose()
  })

  it('prevents an older in-flight load from overwriting state after invalidate', async () => {
    const { load, calls, committed } = controllableLoad()
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => 'healthy',
    })
    void controller.start()
    await Promise.resolve()
    expect(calls.length).toBe(1)
    controller.invalidate()
    calls[0]!.settle()
    await Promise.resolve()
    expect(committed).toEqual([])
    controller.dispose()
  })

  it('commits a load whose generation was never superseded', async () => {
    const { load, calls, committed } = controllableLoad()
    const controller = createAdaptiveRefresh({
      ...base, load, target: fakeTarget().target, isVisible: () => true, pushHealth: () => 'healthy',
    })
    void controller.start()
    await Promise.resolve()
    calls[0]!.settle()
    await Promise.resolve()
    expect(committed).toEqual([1])
    controller.dispose()
  })

  it('removes listeners and clears the timer on dispose', async () => {
    vi.useFakeTimers()
    const { target, count } = fakeTarget()
    const load = vi.fn(async () => {})
    const controller = createAdaptiveRefresh({
      ...base, load, target, isVisible: () => true, pushHealth: () => 'unhealthy',
    })
    await controller.start()
    expect(count('focus') + count('visibilitychange')).toBeGreaterThan(0)
    controller.dispose()
    expect(count('focus')).toBe(0)
    expect(count('visibilitychange')).toBe(0)
    await vi.advanceTimersByTimeAsync(180_000)
    expect(load).toHaveBeenCalledTimes(1)
  })
})
