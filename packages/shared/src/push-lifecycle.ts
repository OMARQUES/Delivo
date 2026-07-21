export type PushLifecycleResult =
  | 'ok'
  | 'off'
  | 'denied'
  | 'unsupported'
  | 'push-service-unavailable'
  | 'backend-failed'
  | 'registration-failed'

export type PushReadiness = 'ready' | 'off' | 'unsupported'
export type PushPermission = 'default' | 'denied' | 'granted'
export type PushUnsubscribe = () => void

/**
 * Observable Push health for the current audience/session. `unknown` until the
 * first terminal registration result exists; `healthy` only while an `ok`
 * registration is live; `unhealthy` after any failure or subscription loss.
 */
export type PushHealthState = 'healthy' | 'unhealthy' | 'unknown'

export type PushSubscriptionPort = {
  applicationServerKey: Uint8Array | null
  unsubscribe: () => Promise<boolean>
}

export type PushLifecycleDependencies<TRegistration, TMessage> = {
  configured: () => boolean
  browserSupported: () => boolean
  firebaseSupported: () => Promise<boolean>
  permission: () => PushPermission
  requestPermission: () => Promise<PushPermission>
  registerWorker: () => Promise<TRegistration>
  getSubscription: (registration: TRegistration) => Promise<PushSubscriptionPort | null>
  vapidKey: () => Uint8Array
  firebaseRegister: (registration: TRegistration) => Promise<void>
  firebaseUnregister: () => Promise<void>
  onRegistered: (callback: (fid: string) => void) => PushUnsubscribe
  onUnregistered: (callback: (fid: string) => void) => PushUnsubscribe
  onForeground: (callback: (message: TMessage) => void) => PushUnsubscribe
  registerBackend: (fid: string) => Promise<void>
  unregisterBackend: () => Promise<void>
  handleForeground: (message: TMessage) => void
  timeoutMs?: number
}

export type PushLifecycle = {
  prepare: () => Promise<PushReadiness>
  refreshGranted: () => Promise<PushLifecycleResult>
  activateFromGesture: (permissionPromise?: Promise<PushPermission>) => Promise<PushLifecycleResult>
  disable: () => Promise<void>
  stopForeground: () => void
  /** Current observable Push health for this audience/session. */
  getHealth: () => PushHealthState
  /** Subscribe to health transitions; the listener is invoked immediately with the current value. */
  subscribeHealth: (listener: (state: PushHealthState) => void) => PushUnsubscribe
}

const FID_TIMEOUT = Symbol('fid-timeout')

function equalBytes(left: Uint8Array | null, right: Uint8Array): boolean {
  return left !== null
    && left.length === right.length
    && left.every((value, index) => value === right[index])
}

function pushServiceUnavailable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; message?: unknown }
  return candidate.name === 'AbortError'
    && typeof candidate.message === 'string'
    && /push service/i.test(candidate.message)
}

export function createPushLifecycle<TRegistration, TMessage>(
  deps: PushLifecycleDependencies<TRegistration, TMessage>,
): PushLifecycle {
  let readiness: PushReadiness | 'unknown' = 'unknown'
  let preparing: Promise<PushReadiness> | null = null
  let activeRegistration: Promise<PushLifecycleResult> | null = null
  let generation = 0
  let currentFid: string | null = null
  let observers: PushUnsubscribe[] = []
  let eventQueue: Promise<void> = Promise.resolve()
  let cancelActiveWait: (() => void) | null = null
  let health: PushHealthState = 'unknown'
  const healthListeners = new Set<(state: PushHealthState) => void>()

  const setHealth = (next: PushHealthState) => {
    if (next === health) return
    health = next
    for (const listener of [...healthListeners]) {
      try { listener(health) } catch { /* listener isolation */ }
    }
  }
  const settleHealth = (result: PushLifecycleResult): PushLifecycleResult => {
    setHealth(result === 'ok' ? 'healthy' : 'unhealthy')
    return result
  }

  const stopObservers = () => {
    for (const unsubscribe of observers.splice(0)) {
      try { unsubscribe() } catch { /* observer already stopped */ }
    }
  }
  const current = (candidate: number) => candidate === generation
  const revokeBackend = async () => {
    try { await deps.unregisterBackend() } catch { /* cleanup is best effort */ }
  }
  const enqueueEvent = (work: () => Promise<void>) => {
    const next = eventQueue.then(work, work)
    eventQueue = next.catch(() => undefined)
  }
  const invalidate = (candidate: number) => {
    if (!current(candidate)) return
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    currentFid = null
    stopObservers()
  }

  function prepare(): Promise<PushReadiness> {
    if (readiness !== 'unknown') return Promise.resolve(readiness)
    if (!deps.configured()) {
      readiness = 'off'
      return Promise.resolve(readiness)
    }
    if (!deps.browserSupported()) {
      readiness = 'unsupported'
      return Promise.resolve(readiness)
    }
    if (!preparing) {
      preparing = deps.firebaseSupported()
        .then((supported) => {
          readiness = supported ? 'ready' : 'unsupported'
          return readiness
        })
        .catch(() => {
          readiness = 'unsupported'
          return readiness
        })
    }
    return preparing
  }

  async function waitForFid(
    fidPromise: Promise<string>,
    timeoutMs: number,
  ): Promise<string | typeof FID_TIMEOUT> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<typeof FID_TIMEOUT>((resolve) => {
      timer = setTimeout(() => resolve(FID_TIMEOUT), timeoutMs)
    })
    let cancel!: (value: typeof FID_TIMEOUT) => void
    const cancelled = new Promise<typeof FID_TIMEOUT>((resolve) => { cancel = resolve })
    const cancelThisWait = () => cancel(FID_TIMEOUT)
    cancelActiveWait = cancelThisWait
    const result = await Promise.race([fidPromise, timeout, cancelled])
    if (timer) clearTimeout(timer)
    if (cancelActiveWait === cancelThisWait) cancelActiveWait = null
    return result
  }

  function startRegistration(
    permissionPromise: Promise<PushPermission>,
  ): Promise<PushLifecycleResult> {
    if (activeRegistration) return activeRegistration

    const operation = (async (): Promise<PushLifecycleResult> => {
      let permission: PushPermission
      try {
        permission = await permissionPromise
      } catch {
        return 'registration-failed'
      }
      if (permission !== 'granted') {
        if (permission === 'denied') await revokeBackend()
        return permission === 'denied' ? 'denied' : 'off'
      }
      const prepared = await prepare()
      if (prepared !== 'ready') return prepared

      const ownGeneration = ++generation
      stopObservers()
      currentFid = null

      try {
        const registration = await deps.registerWorker()
        if (!current(ownGeneration)) return 'registration-failed'
        const subscription = await deps.getSubscription(registration)
        if (!current(ownGeneration)) return 'registration-failed'

        if (subscription && !equalBytes(subscription.applicationServerKey, deps.vapidKey())) {
          await revokeBackend()
          await deps.firebaseUnregister()
          const removed = await subscription.unsubscribe()
          if (!removed) throw new Error('subscription-not-removed')
        }
        if (!current(ownGeneration)) return 'registration-failed'

        let resolveFid!: (fid: string) => void
        const fidPromise = new Promise<string>((resolve) => { resolveFid = resolve })
        observers = [
          deps.onRegistered((fid) => {
            if (current(ownGeneration)) resolveFid(fid)
          }),
          deps.onUnregistered((fid) => {
            if (!current(ownGeneration) || fid !== currentFid) return
            currentFid = null
            setHealth('unhealthy')
            enqueueEvent(revokeBackend)
          }),
          deps.onForeground((message) => {
            if (current(ownGeneration)) deps.handleForeground(message)
          }),
        ]

        await deps.firebaseRegister(registration)
        if (!current(ownGeneration)) return 'registration-failed'
        const fid = await waitForFid(fidPromise, deps.timeoutMs ?? 15_000)
        if (fid === FID_TIMEOUT) {
          invalidate(ownGeneration)
          return 'registration-failed'
        }
        try {
          await deps.registerBackend(fid)
        } catch {
          invalidate(ownGeneration)
          return 'backend-failed'
        }
        if (!current(ownGeneration)) return 'registration-failed'
        currentFid = fid
        return 'ok'
      } catch (error) {
        invalidate(ownGeneration)
        return pushServiceUnavailable(error)
          ? 'push-service-unavailable'
          : 'registration-failed'
      }
    })()

    activeRegistration = operation
    const clear = () => {
      if (activeRegistration === operation) activeRegistration = null
    }
    void operation.then(clear, clear)
    return operation
  }

  function activateFromGesture(permissionOverride?: Promise<PushPermission>): Promise<PushLifecycleResult> {
    if (!deps.configured()) return Promise.resolve('off')
    if (!deps.browserSupported()) return Promise.resolve('unsupported')
    const permission = deps.permission()
    if (permission === 'granted') return startRegistration(Promise.resolve(permission))
    if (permission === 'denied') {
      return revokeBackend().then(() => 'denied' as const)
    }
    const permissionPromise = permissionOverride ?? deps.requestPermission()
    return startRegistration(permissionPromise)
  }

  function refreshGranted(): Promise<PushLifecycleResult> {
    if (activeRegistration) return activeRegistration
    return prepare().then((prepared) => {
      if (prepared !== 'ready') return prepared
      const permission = deps.permission()
      if (permission === 'denied') {
        return revokeBackend().then(() => 'denied' as const)
      }
      if (permission !== 'granted') return 'off' as const
      return startRegistration(Promise.resolve(permission))
    })
  }

  async function disable(): Promise<void> {
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    stopObservers()
    currentFid = null
    setHealth('unhealthy')
    const pending = activeRegistration
    if (pending) await pending.catch(() => undefined)
    await Promise.allSettled([deps.unregisterBackend(), deps.firebaseUnregister()])
  }

  function stopForeground(): void {
    generation += 1
    cancelActiveWait?.()
    cancelActiveWait = null
    stopObservers()
  }

  const getHealth = () => health
  const subscribeHealth = (listener: (state: PushHealthState) => void): PushUnsubscribe => {
    healthListeners.add(listener)
    listener(health)
    return () => { healthListeners.delete(listener) }
  }

  return {
    prepare,
    refreshGranted: () => refreshGranted().then(settleHealth),
    activateFromGesture: (permissionPromise?: Promise<PushPermission>) =>
      activateFromGesture(permissionPromise).then(settleHealth),
    disable,
    stopForeground,
    getHealth,
    subscribeHealth,
  }
}
