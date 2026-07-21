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
 * plus at most one trailing run). A monotonic generation guards against an older
 * in-flight response overwriting newer authoritative state. The Promise returned by
 * a coalesced refresh resolves only after the trailing run completes, so a mutation
 * that `await`s a refresh observes the authoritative reload before continuing.
 */

import type { PushHealthState } from './push-lifecycle'

export type { PushHealthState }

export type AdaptiveRefreshTarget = {
  addEventListener: (type: string, listener: EventListener) => void
  removeEventListener: (type: string, listener: EventListener) => void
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
  /** `focus` event source. Defaults to `window`. */
  focusTarget?: AdaptiveRefreshTarget
  /** `visibilitychange` event source. Defaults to `document` (where the event fires). */
  visibilityTarget?: AdaptiveRefreshTarget
}

export type AdaptiveRefreshController = {
  /** Install listeners, run the initial load, and reconcile the fallback timer. */
  start: () => Promise<void>
  /** Immediate coalesced refresh; resolves after the effective (latest) run completes. */
  refresh: () => Promise<void>
  /** Microtask-coalesced revalidation for event bursts (Push/focus/visibility). */
  revalidate: () => void
  /** Mark current UI state authoritative so any in-flight load cannot overwrite it. */
  invalidate: () => void
  /** Re-read Push health and reconcile the fallback timer. */
  syncHealth: () => void
  /** Clear timers and remove listeners; supersedes any in-flight load. */
  dispose: () => void
}

function defaultVisible(): boolean {
  return typeof document === 'undefined' || document.visibilityState === 'visible'
}

export function createAdaptiveRefresh(options: AdaptiveRefreshOptions): AdaptiveRefreshController {
  const isVisible = options.isVisible ?? defaultVisible
  const focusTarget = options.focusTarget ?? (typeof window === 'undefined' ? undefined : window)
  const visibilityTarget = options.visibilityTarget ?? (typeof document === 'undefined' ? undefined : document)

  let generation = 0
  let running = false
  let trailing = false
  let revalidateScheduled = false
  let timer: ReturnType<typeof setInterval> | undefined
  let disposed = false
  let settleWaiters: Array<() => void> = []

  function flushWaiters(): void {
    const waiters = settleWaiters
    settleWaiters = []
    for (const resolve of waiters) resolve()
  }

  async function cycle(): Promise<void> {
    running = true
    do {
      trailing = false
      const startGeneration = generation
      const ctx: RefreshRunContext = { isStale: () => generation !== startGeneration }
      try {
        await options.load(ctx)
      } catch {
        // The load callback owns its own error handling; swallow to keep the loop alive.
      }
    } while (trailing && !disposed)
    running = false
    flushWaiters()
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    const done = new Promise<void>((resolve) => settleWaiters.push(resolve))
    if (running) {
      // Supersede the in-flight run and schedule exactly one trailing run. `done`
      // resolves only when the loop drains, i.e. after the trailing run commits.
      trailing = true
      generation += 1
    } else {
      void cycle()
    }
    return done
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
    focusTarget?.addEventListener('focus', onFocus)
    visibilityTarget?.addEventListener('visibilitychange', onVisibility)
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
    // Supersede any in-flight load so it cannot commit after teardown, and release
    // any awaiters so a pending `await refresh()` never hangs.
    generation += 1
    flushWaiters()
    if (timer) {
      clearInterval(timer)
      timer = undefined
    }
    focusTarget?.removeEventListener('focus', onFocus)
    visibilityTarget?.removeEventListener('visibilitychange', onVisibility)
  }

  return { start, refresh, revalidate, invalidate, syncHealth, dispose }
}
