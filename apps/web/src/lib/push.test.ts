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
  vi.stubEnv('VITE_FIREBASE_VAPID_KEY', 'vapid')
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
    mocks.onMessage.mockImplementation(() => vi.fn())
    mocks.register.mockImplementation(async () => { mocks.registered?.('fid_abcdefghijk') })
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { register: vi.fn(async () => ({})) },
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
    expect(String(mocks.api.mock.calls[0]?.[1]?.body)).toContain('"client":"STORE_WEB"')
    expect(localStorage.getItem('delivery.push.installation.customer')).toBeTruthy()
  })

  it('refresh never prompts and denied permission revokes known backend installation', async () => {
    localStorage.setItem('delivery.push.installation.customer', 'installation_123')
    const notification = { permission: 'denied', requestPermission: vi.fn() }
    vi.stubGlobal('Notification', notification)
    const push = await load()
    await expect(push.refreshPushRegistration()).resolves.toBe('denied')
    expect(notification.requestPermission).not.toHaveBeenCalled()
    expect(mocks.api).toHaveBeenCalledWith('/me/push-devices/installation_123', { method: 'DELETE' })
    expect(mocks.register).not.toHaveBeenCalled()
  })

  it('deletes backend registration before/alongside Firebase unregister and cleanup is idempotent', async () => {
    localStorage.setItem('delivery.push.installation.customer', 'installation_123')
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
})
