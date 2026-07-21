/**
 * Adaptive operational refresh coordinator.
 *
 * Push, mutation responses, and focus/visibility revalidation are the primary
 * convergence paths. A bounded fallback timer runs only while Push is unhealthy
 * and the document is visible; a healthy Push or a hidden document runs zero
 * timer-backed requests. `pollingEnabled === false` is a hard-off diagnostic mode
 * that never schedules the fallback timer but still allows explicit refreshes.
 *
 * Every refresh is single-flight with a trailing coalesce (at most one in-flight
 * plus at most one trailing run), and a monotonic generation guards against an
 * older in-flight response overwriting newer authoritative state.
 */

import type { PushHealthState } from './push-lifecycle'

export type { PushHealthState }

export type AdaptiveRefreshTarget = {
  addEventListener: (type: 'focus' | 'visibilitychange', listener: EventListener) => void
  removeEventListener: (type: 'focus' | 'visibilitychange', listener: EventListener) => void
}

/** Passed to the load callback so it can drop a superseded response before committing. */
export type RefreshRunContext = {
  isStale: () => boolean
}

export type AdaptiveRefreshOptions = {
  /** Fetch authoritative data. Must consult `ctx.isStale()` before committing to UI state. */
  load: (ctx: RefreshRunContext) => void | Promise<void>
  /** Fallback interval in milliseconds (environment-controlled; 60000 in staging). */
  intervalMs: number
  /** Hard-off diagnostic switch. When false, the fallback timer never starts. */
  pollingEnabled: boolean
  /** Current Push health for the active audience/session. */
  pushHealth: () => PushHealthState
  /** Defaults to `document.visibilityState === 'visible'`. */
  isVisible?: () => boolean
  /** Focus/visibility event source. Defaults to `window`. */
  target?: AdaptiveRefreshTarget
}

export type AdaptiveRefreshController = {
  /** Install listeners, run the initial load, and reconcile the fallback timer. */
  start: () => Promise<void>
  /** Immediate coalesced refresh (mutation fallback / explicit trigger). */
  refresh: () => Promise<void>
  /** Microtask-coalesced revalidation for event bursts (Push/focus/visibility). */
  revalidate: () => void
  /** Mark current UI state authoritative so any in-flight load cannot overwrite it. */
  invalidate: () => void
  /** Re-read Push health and reconcile the fallback timer. */
  syncHealth: () => void
  /** Clear timers and remove listeners. */
  dispose: () => void
}

function defaultVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

export function createAdaptiveRefresh(options: AdaptiveRefreshOptions): AdaptiveRefreshController {
  const isVisible = options.isVisible ?? defaultVisible
  const target = options.target ?? (typeof window === 'undefined' ? undefined : window)

  let generation = 0
  let inFlight: Promise<void> | null = null
  let trailing = false
  let revalidateScheduled = false
  let timer: ReturnType<typeof setInterval> | undefined
  let disposed = false

  function run(): Promise<void> {
    const startGeneration = generation
    const ctx: RefreshRunContext = { isStale: () => generation !== startGeneration }
    const operation = (async () => {
      try {
        await options.load(ctx)
      } finally {
        inFlight = null
        if (trailing && !disposed) {
          trailing = false
          void run()
        }
      }
    })()
    inFlight = operation
    return operation
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    if (inFlight) {
      trailing = true
      generation += 1
      return inFlight
    }
    return run()
  }

  function revalidate(): void {
    if (disposed || revalidateScheduled) return
    revalidateScheduled = true
    queueMicrotask(() => {
      revalidateScheduled = false
      if (!disposed) void refresh()
    })
  }

  function invalidate(): void {
    generation += 1
  }

  function shouldPoll(): boolean {
    return options.pollingEnabled && options.pushHealth() === 'unhealthy' && isVisible()
  }

  function reconcileTimer(): void {
    if (disposed) return
    if (shouldPoll()) {
      if (!timer) timer = setInterval(() => void refresh(), options.intervalMs)
    } else if (timer) {
      clearInterval(timer)
      timer = undefined
    }
  }

  const onFocus: EventListener = () => revalidate()
  const onVisibility: EventListener = () => {
    if (isVisible()) revalidate()
    reconcileTimer()
  }

  function start(): Promise<void> {
    if (disposed) return Promise.resolve()
    target?.addEventListener('focus', onFocus)
    target?.addEventListener('visibilitychange', onVisibility)
    const initial = refresh()
    reconcileTimer()
    return initial
  }

  function syncHealth(): void {
    reconcileTimer()
  }

  function dispose(): void {
    if (disposed) return
    disposed = true
    trailing = false
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    target?.removeEventListener('focus', onFocus)
    target?.removeEventListener('visibilitychange', onVisibility)
  }

  return { start, refresh, revalidate, invalidate, syncHealth, dispose }
}
