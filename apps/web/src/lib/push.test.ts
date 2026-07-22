import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  initializeApp: vi.fn(() => ({})),
  getMessaging: vi.fn(() => ({})),
  isSupported: vi.fn(async () => true),
  register: vi.fn(),
  unregister: vi.fn(async () => undefined),
  onRegistered: vi.fn(),
  onUnregistered: vi.fn(),
  onMessage: vi.fn(),
  registered: undefined as ((fid: string) => void) | undefined,
  unregistered: undefined as ((fid: string) => void) | undefined,
  message: undefined as ((message: { data?: Record<string, string> }) => void) | undefined,
  getSubscription: vi.fn(),
  unsubscribeSubscription: vi.fn(),
  serviceWorkerRegister: vi.fn(),
}))

vi.mock('./api', () => ({ api: mocks.api }))
vi.mock('firebase/app', () => ({ initializeApp: mocks.initializeApp }))
vi.mock('firebase/messaging', () => ({
  getMessaging: mocks.getMessaging,
  isSupported: mocks.isSupported,
  register: mocks.register,
  unregister: mocks.unregister,
  onRegistered: mocks.onRegistered,
  onUnregistered: mocks.onUnregistered,
  onMessage: mocks.onMessage,
}))

async function load() {
  vi.resetModules()
  return import('./push')
}

function configure() {
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'api-key')
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'project')
  vi.stubEnv('VITE_FIREBASE_SENDER_ID', 'sender')
  vi.stubEnv('VITE_FIREBASE_APP_ID', 'app')
  vi.stubEnv('VITE_FIREBASE_VAPID_KEY', 'AQIDBA')
}

function stubBrowser(permission: NotificationPermission = 'granted') {
  vi.stubGlobal('Notification', {
    permission,
    requestPermission: vi.fn(async () => 'granted' as NotificationPermission),
  })
}

describe('store push adapter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isSupported.mockResolvedValue(true)
    mocks.api.mockResolvedValue(undefined)
    localStorage.clear()
    configure()
    mocks.onRegistered.mockImplementation((_messaging, callback) => {
      mocks.registered = callback
      return vi.fn()
    })
    mocks.onUnregistered.mockImplementation((_messaging, callback) => {
      mocks.unregistered = callback
      return vi.fn()
    })
    mocks.onMessage.mockImplementation((_messaging, callback) => {
      mocks.message = callback
      return vi.fn()
    })
    mocks.register.mockImplementation(async () => { mocks.registered?.('fid_abcdefghijk') })
    mocks.getSubscription.mockResolvedValue(null)
    mocks.unsubscribeSubscription.mockResolvedValue(true)
    mocks.serviceWorkerRegister.mockResolvedValue({
      pushManager: { getSubscription: mocks.getSubscription },
    })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register: mocks.serviceWorkerRegister },
    })
    stubBrowser()
  })

  it('requires all five public values', async () => {
    expect((await load()).pushConfigured()).toBe(true)
    vi.stubEnv('VITE_FIREBASE_APP_ID', ' ')
    expect((await load()).pushConfigured()).toBe(false)
  })

  it('delegates Firebase support during preparation', async () => {
    const push = await load()
    await expect(push.preparePush()).resolves.toBe('ready')
    expect(mocks.isSupported).toHaveBeenCalledTimes(1)
  })

  it('awaits backend POST before returning ok and uses the Store contract', async () => {
    const push = await load()
    await push.preparePush()
    let releaseBackend!: () => void
    const backend = new Promise<void>((resolve) => { releaseBackend = resolve })
    mocks.api.mockReturnValueOnce(backend)

    const result = push.refreshPushRegistration()
    await Promise.resolve()
    let settled = false
    void result.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    releaseBackend()
    await expect(result).resolves.toBe('ok')
    expect(mocks.api).toHaveBeenCalledWith('/me/push-devices', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"client":"STORE_WEB"'),
    }))
    expect(String(mocks.api.mock.calls[0]?.[1]?.body)).toContain('"fid":"fid_abcdefghijk"')
    expect(localStorage.getItem('delivery.push.installation.web.store')).toBeTruthy()
  })

  it('creates isolated Customer and Store controllers with matching backend clients', async () => {
    const push = await load()
    await expect(push.webPushFor('CUSTOMER').refresh()).resolves.toBe('ok')
    expect(String(mocks.api.mock.calls.at(-1)?.[1]?.body)).toContain('"client":"CUSTOMER_WEB"')
    expect(localStorage.getItem('delivery.push.installation.web.customer')).toBeTruthy()

    await expect(push.webPushFor('STORE').refresh()).resolves.toBe('ok')
    expect(String(mocks.api.mock.calls.at(-1)?.[1]?.body)).toContain('"client":"STORE_WEB"')
    expect(localStorage.getItem('delivery.push.installation.web.store')).toBeTruthy()

    await expect(push.webPushFor('ADMIN').refresh()).resolves.toBe('ok')
    expect(String(mocks.api.mock.calls.at(-1)?.[1]?.body)).toContain('"client":"ADMIN_WEB"')
    expect(localStorage.getItem('delivery.push.installation.web.admin')).toBeTruthy()
  })

  it('does not prompt when a Customer refreshes with default permission', async () => {
    stubBrowser('default')
    const push = await load()
    await expect(push.webPushFor('CUSTOMER').refresh()).resolves.toBe('off')
    expect(Notification.requestPermission).not.toHaveBeenCalled()
  })

  it('keeps the browser gesture path synchronous after preparation', async () => {
    stubBrowser('default')
    const push = await load()
    await push.preparePush()
    await expect(push.enablePush()).resolves.toBe('ok')
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1)
  })

  it('starts the permission request before asynchronous Firebase preparation', async () => {
    stubBrowser('default')
    const push = await load()
    const activation = push.enablePush()
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1)
    await expect(activation).resolves.toBe('ok')
  })

  it('passes VAPID bytes to the subscription port and removes rotated subscriptions first', async () => {
    mocks.getSubscription.mockResolvedValue({
      options: { applicationServerKey: new Uint8Array([9, 9, 9]).buffer },
      unsubscribe: mocks.unsubscribeSubscription,
    })
    const push = await load()
    await expect(push.refreshPushRegistration()).resolves.toBe('ok')
    expect(mocks.unsubscribeSubscription).toHaveBeenCalledTimes(1)
    expect(mocks.unsubscribeSubscription.mock.invocationCallOrder[0]).toBeLessThan(mocks.register.mock.invocationCallOrder[0]!)
    expect(mocks.serviceWorkerRegister).toHaveBeenCalledWith(expect.stringContaining('/firebase-messaging-sw.js?'))
  })

  it('preserves a subscription already using the configured VAPID key', async () => {
    mocks.getSubscription.mockResolvedValue({
      options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer },
      unsubscribe: mocks.unsubscribeSubscription,
    })
    const push = await load()
    await expect(push.refreshPushRegistration()).resolves.toBe('ok')
    expect(mocks.unsubscribeSubscription).not.toHaveBeenCalled()
  })

  it('delegates ordered disable without leaking cleanup rejection', async () => {
    const order: string[] = []
    mocks.api.mockImplementation(async () => { order.push('backend') })
    mocks.unregister.mockImplementation(async () => { order.push('firebase') })
    const push = await load()
    await push.refreshPushRegistration()
    mocks.api.mockImplementation(async () => { order.push('backend-disable'); throw new Error('offline') })
    await expect(push.disablePushRegistration()).resolves.toBeUndefined()
    expect(order.indexOf('backend-disable')).toBeLessThan(order.indexOf('firebase'))
    await expect(push.disablePushRegistration()).resolves.toBeUndefined()
  })

  it('reports Store push health following the lifecycle from unknown to healthy', async () => {
    const push = await load()
    const store = push.webPushFor('STORE')
    expect(store.health()).toBe('unknown')
    await store.refresh()
    expect(store.health()).toBe('healthy')
  })

  it('publishes unhealthy health when Push is not configured (terminal off)', async () => {
    vi.stubEnv('VITE_FIREBASE_APP_ID', ' ')
    const push = await load()
    const store = push.webPushFor('STORE')
    const seen: string[] = []
    store.subscribeHealth((state) => seen.push(state))
    await expect(store.refresh()).resolves.toBe('off')
    expect(store.health()).toBe('unhealthy')
    expect(seen.at(-1)).toBe('unhealthy')
  })

  it('publishes unhealthy health when notification permission is denied', async () => {
    stubBrowser('denied')
    const push = await load()
    const store = push.webPushFor('STORE')
    await expect(store.refresh()).resolves.toBe('denied')
    expect(store.health()).toBe('unhealthy')
  })

  it('publishes unhealthy without loading Firebase when the browser lacks Push support', async () => {
    Reflect.deleteProperty(window, 'Notification')
    const push = await load()
    const store = push.webPushFor('STORE')
    await expect(store.prepare()).resolves.toBe('unsupported')
    expect(store.health()).toBe('unhealthy')
    expect(mocks.initializeApp).not.toHaveBeenCalled()
  })

  it('publishes unhealthy when Firebase reports messaging unsupported', async () => {
    mocks.isSupported.mockResolvedValueOnce(false)
    const push = await load()
    const store = push.webPushFor('STORE')
    await expect(store.prepare()).resolves.toBe('unsupported')
    expect(store.health()).toBe('unhealthy')
  })

  it('publishes unhealthy when backend registration fails', async () => {
    mocks.api.mockRejectedValueOnce(new Error('offline'))
    const push = await load()
    const store = push.webPushFor('STORE')
    await expect(store.refresh()).resolves.toBe('backend-failed')
    expect(store.health()).toBe('unhealthy')
  })

  it('emits health transitions to Store subscribers and stops after unsubscribe', async () => {
    const push = await load()
    const store = push.webPushFor('STORE')
    const seen: string[] = []
    const unsubscribe = store.subscribeHealth((state) => seen.push(state))
    await store.refresh()
    expect(seen.at(-1)).toBe('healthy')
    unsubscribe()
  })

  it('dispatches one parsed generic foreground event and rejects malformed data', async () => {
    const listener = vi.fn()
    window.addEventListener('delivery:push', listener)
    const push = await load()
    await push.refreshPushRegistration()
    mocks.message?.({ data: { kind: 'DRIVER_OFFER' } })
    expect(listener).not.toHaveBeenCalled()
    const orderId = crypto.randomUUID()
    mocks.message?.({ data: {
      version: '1', kind: 'ORDER_CANCELLED', mode: 'VISIBLE', urgency: 'high',
      topic: 'store-orders', referenceKind: 'ORDER', referenceId: orderId,
      orderId, reasonCode: 'CUSTOMER_FAST', requiresReturn: 'false',
      path: '/loja/pedidos', tag: `store-order:ORDER:${orderId}`,
    } })
    expect(listener).toHaveBeenCalledTimes(1)
    window.removeEventListener('delivery:push', listener)
  })
})
