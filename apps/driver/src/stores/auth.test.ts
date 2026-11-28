import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { __resetAuthCoordinator, eraseLegacyAuthStorage, useAuthStore } from './auth'

const pushMocks = vi.hoisted(() => ({
  disable: vi.fn(async () => undefined),
  refresh: vi.fn(async () => 'ok' as const),
}))
vi.mock('../lib/push', () => ({
  disablePushRegistration: pushMocks.disable,
  refreshPushRegistration: pushMocks.refresh,
}))

const tokens = { accessToken: 'acc-1', accessExpiresAt: new Date(Date.now() + 300_000).toISOString() }
const driver = { id: 'd1', name: 'Dan', role: 'DRIVER' as const, status: 'ACTIVE' as const, phone: '44', email: 'dan@email.com' }
const customer = { ...driver, id: 'c1', role: 'CUSTOMER' as const }
const verificationId = '123e4567-e89b-42d3-a456-426614174000'
const flow = {
  verificationId,
  expiresAt: new Date(Date.now() + 600_000).toISOString(),
  resendAt: new Date(Date.now() + 60_000).toISOString(),
}

beforeEach(() => {
  setActivePinia(createPinia())
  __resetAuthCoordinator()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  pushMocks.disable.mockClear()
  pushMocks.refresh.mockClear()
})

describe('driver auth store', () => {
  it('sends Turnstile token on login and keeps the driver session in memory only', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ user: driver, ...tokens }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const store = useAuthStore()

    await store.login('dan@email.com', 'senha123', 'login-token')

    const calls = fetchMock.mock.calls as unknown as Array<[string, RequestInit]>
    expect(JSON.parse(String(calls[0]![1]!.body))).toEqual({
      email: 'dan@email.com', password: 'senha123', turnstileToken: 'login-token',
    })
    expect(store.accessToken).toBe('acc-1')
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
  })

  it('rejects non-DRIVER login response before persistence', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ user: customer, ...tokens }), { status: 200 })))
    const store = useAuthStore()
    await expect(store.login('customer@example.test', 'senha123')).rejects.toThrow('não é de entregador')
    expect(store.isAuthenticated).toBe(false)
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
  })

  it('fails closed on malformed login response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })))
    const store = useAuthStore()
    await expect(store.login('driver@example.test', 'senha123')).rejects.toThrow('não é de entregador')
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
  })

  it('erases the legacy persisted key on startup and never hydrates from storage', () => {
    localStorage.setItem('delivery.driver.auth', JSON.stringify({ user: customer, ...tokens }))
    const store = useAuthStore()
    expect(store.isAuthenticated).toBe(false) // memory-only, no hydration
    eraseLegacyAuthStorage()
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
  })

  it('logout clears memory only after a confirmed server revocation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
    const store = useAuthStore()
    store.setSession({ user: driver, ...tokens })
    await store.logout()
    expect(store.isAuthenticated).toBe(false)
    expect(pushMocks.disable).toHaveBeenCalledOnce()
  })

  it('does not claim logout when server revocation fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'SESSION_REVOCATION_UNAVAILABLE' }), { status: 503 })))
    const store = useAuthStore()
    store.setSession({ user: driver, ...tokens })
    await expect(store.logout()).rejects.toBeTruthy()
    expect(store.isAuthenticated).toBe(true)
    expect(pushMocks.disable).not.toHaveBeenCalled()
  })

  it('does not disable Push when logout-all fails before revocation', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'SESSION_REVOCATION_UNAVAILABLE' }), { status: 503 })))
    const store = useAuthStore()
    store.setSession({ user: driver, ...tokens })
    await expect(store.logoutAll()).rejects.toBeTruthy()
    expect(store.isAuthenticated).toBe(true)
    expect(pushMocks.disable).not.toHaveBeenCalled()
  })

  it('refreshes an expired access token before logout', async () => {
    const refreshed = { user: driver, accessToken: 'acc-fresh', accessExpiresAt: new Date(Date.now() + 300_000).toISOString() }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(refreshed), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const store = useAuthStore()
    store.setSession({ user: driver, accessToken: 'acc-old', accessExpiresAt: new Date(Date.now() - 1).toISOString() })
    await store.logout()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/auth/refresh')
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/auth/logout')
    expect(store.isAuthenticated).toBe(false)
  })

  it('keeps valid memory session on transient refresh failure', async () => {
    const store = useAuthStore()
    store.setSession({ user: driver, ...tokens })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ code: 'SESSION_REVOCATION_UNAVAILABLE' }), { status: 503 })))
    const outcome = await store.requestRefresh()
    expect(outcome.status).toBe('unavailable')
    expect(store.isAuthenticated).toBe(true)
  })

  it('changePassword replaces memory state and re-registers Push under the new session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ user: driver, ...tokens }), { status: 200 })))
    const store = useAuthStore()
    await store.changePassword('senha-atual', 'nova-senha-super-1')
    expect(store.accessToken).toBe('acc-1')
    expect(pushMocks.refresh).toHaveBeenCalledOnce()
  })

  it('starts DRIVER registration with required identity fields and no session', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify(flow), { status: 202 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const store = useAuthStore()

    await store.registerDriver({
      name: 'Dan',
      phone: '44999998888',
      email: 'dan@email.com',
      password: 'safe-driver-password',
      acceptedTerms: true,
      turnstileToken: 'register-token',
    })

    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({
      name: 'Dan', phone: '44999998888', email: 'dan@email.com',
      password: 'safe-driver-password', acceptedTerms: true,
      role: 'DRIVER', turnstileToken: 'register-token', acceptPasswordRisk: false,
    })
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
    const timing = sessionStorage.getItem(`delivery.driver.auth.verification.${verificationId}`)!
    expect(timing).not.toContain('safe-driver-password')
    expect(timing).not.toContain('dan@email.com')
  })

  it('confirms DRIVER pending approval without storing tokens', async () => {
    sessionStorage.setItem(`delivery.driver.auth.verification.${verificationId}`, JSON.stringify(flow))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      kind: 'DRIVER_PENDING_APPROVAL', user: { ...driver, status: 'PENDING_APPROVAL' },
    }), { status: 200 })))
    const store = useAuthStore()

    await expect(store.confirmEmail(verificationId, '123456')).resolves.toMatchObject({ kind: 'DRIVER_PENDING_APPROVAL' })
    expect(store.isAuthenticated).toBe(false)
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
    expect(sessionStorage.getItem(`delivery.driver.auth.verification.${verificationId}`)).toBeNull()
  })

  it('discards CUSTOMER confirmation tokens before persistence', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      kind: 'CUSTOMER_SESSION', user: customer, ...tokens,
    }), { status: 200 })))
    const store = useAuthStore()
    await expect(store.confirmEmail(verificationId, '123456')).rejects.toThrow('não é de entregador')
    expect(store.isAuthenticated).toBe(false)
    expect(localStorage.getItem('delivery.driver.auth')).toBeNull()
  })

  it('resends with adaptive Turnstile token and updates public timing only', async () => {
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify(flow), { status: 202 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const store = useAuthStore()
    await store.resendEmail(verificationId, 'resend-token')
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body)))
      .toEqual({ verificationId, turnstileToken: 'resend-token' })
    expect(sessionStorage.getItem(`delivery.driver.auth.verification.${verificationId}`)).not.toContain('resend-token')
  })
})
