import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  api: vi.fn(),
  initializeApp: vi.fn(() => ({})),
  getMessaging: vi.fn(() => ({})),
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
}))

vi.mock('./api', () => ({ api: mocks.api }))
vi.mock('firebase/app', () => ({ initializeApp: mocks.initializeApp }))
vi.mock('firebase/messaging', () => ({
  getMessaging: mocks.getMessaging,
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

describe('push lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register: vi.fn(async () => ({ pushManager: { getSubscription: mocks.getSubscription } })) },
    })
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: vi.fn(async () => 'granted') })
  })

  it('requires all five public values', async () => {
    expect((await load()).pushConfigured()).toBe(true)
    vi.stubEnv('VITE_FIREBASE_APP_ID', ' ')
    expect((await load()).pushConfigured()).toBe(false)
  })

  it('attaches observers before registration and POSTs only the FID contract', async () => {
    const push = await load()
    await expect(push.enablePush()).resolves.toBe('ok')
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1)
    expect(mocks.onRegistered.mock.invocationCallOrder[0]).toBeLessThan(mocks.register.mock.invocationCallOrder[0]!)
    expect(mocks.api).toHaveBeenCalledWith('/me/push-devices', expect.objectContaining({
      method: 'POST',
      body: expect.stringContaining('"fid":"fid_abcdefghijk"'),
    }))
    expect(String(mocks.api.mock.calls[0]?.[1]?.body)).toContain('"client":"DRIVER_WEB"')
    expect(localStorage.getItem('delivery.push.installation.driver')).toBeTruthy()
  })

  it('refresh never prompts and denied permission revokes known backend installation', async () => {
    localStorage.setItem('delivery.push.installation.driver', 'installation_123')
    const notification = { permission: 'denied', requestPermission: vi.fn() }
    vi.stubGlobal('Notification', notification)
    const push = await load()
    await expect(push.refreshPushRegistration()).resolves.toBe('denied')
    expect(notification.requestPermission).not.toHaveBeenCalled()
    expect(mocks.api).toHaveBeenCalledWith('/me/push-devices/installation_123', { method: 'DELETE' })
    expect(mocks.register).not.toHaveBeenCalled()
  })

  it('deletes backend registration before/alongside Firebase unregister and cleanup is idempotent', async () => {
    localStorage.setItem('delivery.push.installation.driver', 'installation_123')
    const push = await load()
    await push.refreshPushRegistration()
    mocks.api.mockRejectedValueOnce(new Error('offline'))
    await expect(push.disablePushRegistration()).resolves.toBeUndefined()
    expect(mocks.unregister).toHaveBeenCalledTimes(1)
    expect(() => {
      push.stopPushForegroundListener()
      push.stopPushForegroundListener()
    }).not.toThrow()
  })

  it('removes a PushSubscription created with a rotated VAPID key before registration', async () => {
    mocks.getSubscription.mockResolvedValue({
      options: { applicationServerKey: new Uint8Array([9, 9, 9]).buffer },
      unsubscribe: mocks.unsubscribeSubscription,
    })

    const push = await load()
    await expect(push.enablePush()).resolves.toBe('ok')

    expect(mocks.unsubscribeSubscription).toHaveBeenCalledTimes(1)
    expect(mocks.unsubscribeSubscription.mock.invocationCallOrder[0]).toBeLessThan(mocks.register.mock.invocationCallOrder[0]!)
  })

  it('preserves a PushSubscription already using the configured VAPID key', async () => {
    mocks.getSubscription.mockResolvedValue({
      options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer },
      unsubscribe: mocks.unsubscribeSubscription,
    })

    const push = await load()
    await expect(push.enablePush()).resolves.toBe('ok')

    expect(mocks.unsubscribeSubscription).not.toHaveBeenCalled()
  })

  it('routes foreground offers and cancellations to their matching views', async () => {
    const offerListener = vi.fn()
    const cancellationListener = vi.fn()
    window.addEventListener('delivery:driver-offer', offerListener)
    window.addEventListener('delivery:order-cancelled', cancellationListener)
    const push = await load()
    await push.enablePush()

    mocks.message?.({ data: { kind: 'DRIVER_OFFER', orderId: 'order-1' } })
    expect(offerListener).toHaveBeenCalledTimes(1)
    expect(cancellationListener).not.toHaveBeenCalled()
    mocks.message?.({ data: { kind: 'ORDER_CANCELLED', orderId: 'order-1' } })
    expect(cancellationListener).toHaveBeenCalledTimes(1)

    window.removeEventListener('delivery:driver-offer', offerListener)
    window.removeEventListener('delivery:order-cancelled', cancellationListener)
  })
})
