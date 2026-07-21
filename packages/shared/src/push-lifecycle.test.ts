import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPushLifecycle, type PushLifecycleDependencies, type PushPermission } from './push-lifecycle'

type Registration = { id: string }
type Message = { kind: string }

function harness() {
  let registered: ((fid: string) => void) | undefined
  let unregistered: ((fid: string) => void) | undefined
  let foreground: ((message: Message) => void) | undefined
  const order: string[] = []
  const subscription = {
    applicationServerKey: new Uint8Array([1, 2, 3, 4]) as Uint8Array | null,
    unsubscribe: vi.fn(async () => { order.push('subscription:unsubscribe'); return true }),
  }
  const deps: PushLifecycleDependencies<Registration, Message> = {
    configured: () => true,
    browserSupported: () => true,
    firebaseSupported: vi.fn(async () => true),
    permission: vi.fn<() => PushPermission>(() => 'granted'),
    requestPermission: vi.fn<() => Promise<PushPermission>>(async () => 'granted'),
    registerWorker: vi.fn(async () => ({ id: 'worker' })),
    getSubscription: vi.fn(async () => subscription),
    vapidKey: () => new Uint8Array([1, 2, 3, 4]),
    firebaseRegister: vi.fn(async () => { order.push('firebase:register'); registered?.('fid_abcdefghijk') }),
    firebaseUnregister: vi.fn(async () => { order.push('firebase:unregister'); unregistered?.('fid_old') }),
    onRegistered: vi.fn((callback) => { registered = callback; return vi.fn() }),
    onUnregistered: vi.fn((callback) => { unregistered = callback; return vi.fn() }),
    onForeground: vi.fn((callback) => { foreground = callback; return vi.fn() }),
    registerBackend: vi.fn(async () => { order.push('backend:register') }),
    unregisterBackend: vi.fn(async () => { order.push('backend:unregister') }),
    handleForeground: vi.fn(),
    timeoutMs: 15_000,
  }
  return { deps, lifecycle: createPushLifecycle(deps), order, subscription,
    emitRegistered: (fid: string) => registered?.(fid),
    emitUnregistered: (fid: string) => unregistered?.(fid),
    emitForeground: (message: Message) => foreground?.(message) }
}

describe('createPushLifecycle', () => {
  beforeEach(() => vi.useRealTimers())

  it('prepares support without prompting and auto-refreshes granted permission', async () => {
    const h = harness()
    await expect(h.lifecycle.prepare()).resolves.toBe('ready')
    expect(h.deps.requestPermission).not.toHaveBeenCalled()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('ok')
    expect(h.deps.registerBackend).toHaveBeenCalledWith('fid_abcdefghijk')
  })

  it('requests default permission synchronously before readiness completes', async () => {
    const h = harness()
    vi.mocked(h.deps.permission).mockReturnValue('default')
    const activation = h.lifecycle.activateFromGesture()
    expect(h.deps.requestPermission).toHaveBeenCalledTimes(1)
    await expect(activation).resolves.toBe('ok')
  })

  it('requires backend success before reporting ok', async () => {
    const h = harness()
    vi.mocked(h.deps.registerBackend).mockRejectedValue(new Error('hidden upstream text'))
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('backend-failed')
  })

  it('classifies Push Service AbortError without exposing its message', async () => {
    const h = harness()
    vi.mocked(h.deps.firebaseRegister).mockRejectedValue(
      Object.assign(new Error('Registration failed - push service error'), { name: 'AbortError' }),
    )
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('push-service-unavailable')
  })

  it('times out a missing FID and ignores its late callback', async () => {
    vi.useFakeTimers()
    const h = harness()
    vi.mocked(h.deps.firebaseRegister).mockResolvedValue(undefined)
    await h.lifecycle.prepare()
    const result = h.lifecycle.refreshGranted()
    await vi.advanceTimersByTimeAsync(15_001)
    await expect(result).resolves.toBe('registration-failed')
    h.emitRegistered('fid_late_abcdefgh')
    await Promise.resolve()
    expect(h.deps.registerBackend).not.toHaveBeenCalled()
  })

  it('single-flights concurrent activation and refresh', async () => {
    const h = harness()
    await h.lifecycle.prepare()
    const first = h.lifecycle.refreshGranted()
    const second = h.lifecycle.refreshGranted()
    await expect(Promise.all([first, second])).resolves.toEqual(['ok', 'ok'])
    expect(h.deps.firebaseRegister).toHaveBeenCalledTimes(1)
  })

  it('rotates an old VAPID subscription in cleanup-before-register order', async () => {
    const h = harness()
    h.subscription.applicationServerKey = new Uint8Array([9, 9, 9])
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('ok')
    expect(h.order).toEqual([
      'backend:unregister', 'firebase:unregister', 'subscription:unsubscribe',
      'firebase:register', 'backend:register',
    ])
  })

  it('preserves a current VAPID subscription', async () => {
    const h = harness()
    h.subscription.applicationServerKey = new Uint8Array([1, 2, 3, 4])
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(h.deps.firebaseUnregister).not.toHaveBeenCalled()
    expect(h.subscription.unsubscribe).not.toHaveBeenCalled()
  })

  it('ignores callbacks from a stopped generation and handles foreground once', async () => {
    const h = harness()
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    await h.lifecycle.disable()
    h.emitUnregistered('fid_abcdefghijk')
    h.emitForeground({ kind: 'ORDER_CANCELLED' })
    await Promise.resolve()
    expect(h.deps.unregisterBackend).toHaveBeenCalledTimes(1)
    expect(h.deps.handleForeground).not.toHaveBeenCalled()
  })

  it('returns off when Push is not configured', async () => {
    const h = harness()
    vi.spyOn(h.deps, 'configured').mockReturnValue(false)
    await expect(h.lifecycle.prepare()).resolves.toBe('off')
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('off')
  })

  it('returns unsupported for shallow browser support or Firebase support failure', async () => {
    const shallow = harness()
    vi.spyOn(shallow.deps, 'browserSupported').mockReturnValue(false)
    await expect(shallow.lifecycle.prepare()).resolves.toBe('unsupported')

    const firebase = harness()
    vi.mocked(firebase.deps.firebaseSupported).mockResolvedValue(false)
    await expect(firebase.lifecycle.prepare()).resolves.toBe('unsupported')
  })

  it('returns denied and revokes backend when permission is denied', async () => {
    const h = harness()
    vi.mocked(h.deps.permission).mockReturnValue('denied')
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('denied')
    expect(h.deps.unregisterBackend).toHaveBeenCalledTimes(1)
  })

  it('classifies unexpected registration failure and cleans observers', async () => {
    const h = harness()
    vi.mocked(h.deps.firebaseRegister).mockRejectedValue(new Error('hidden failure'))
    await h.lifecycle.prepare()
    await expect(h.lifecycle.refreshGranted()).resolves.toBe('registration-failed')
    expect(h.deps.onRegistered).toHaveBeenCalledTimes(1)
    await h.lifecycle.stopForeground()
    expect(h.deps.unregisterBackend).not.toHaveBeenCalled()
  })
})

describe('createPushLifecycle observable health', () => {
  beforeEach(() => vi.useRealTimers())

  it('starts unknown and becomes healthy only after a successful registration', async () => {
    const h = harness()
    expect(h.lifecycle.getHealth()).toBe('unknown')
    await h.lifecycle.prepare()
    expect(h.lifecycle.getHealth()).toBe('unknown')
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('healthy')
  })

  it('becomes unhealthy after a terminal backend failure', async () => {
    const h = harness()
    vi.mocked(h.deps.registerBackend).mockRejectedValue(new Error('hidden upstream text'))
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('unhealthy')
  })

  it('becomes unhealthy when Push is not configured', async () => {
    const h = harness()
    vi.spyOn(h.deps, 'configured').mockReturnValue(false)
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('unhealthy')
  })

  it('degrades to unhealthy when the subscription is unregistered after registration', async () => {
    const h = harness()
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('healthy')
    h.emitUnregistered('fid_abcdefghijk')
    await Promise.resolve()
    expect(h.lifecycle.getHealth()).toBe('unhealthy')
  })

  it('returns to healthy after a later successful refresh', async () => {
    const h = harness()
    vi.mocked(h.deps.registerBackend).mockRejectedValueOnce(new Error('transient'))
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('unhealthy')
    await h.lifecycle.refreshGranted()
    expect(h.lifecycle.getHealth()).toBe('healthy')
  })

  it('notifies subscribers of the current value and every transition, then stops after unsubscribe', async () => {
    const h = harness()
    const seen: string[] = []
    const unsubscribe = h.lifecycle.subscribeHealth((state) => seen.push(state))
    expect(seen).toEqual(['unknown'])
    await h.lifecycle.prepare()
    await h.lifecycle.refreshGranted()
    expect(seen).toEqual(['unknown', 'healthy'])
    unsubscribe()
    h.emitUnregistered('fid_abcdefghijk')
    await Promise.resolve()
    expect(seen).toEqual(['unknown', 'healthy'])
  })
})
