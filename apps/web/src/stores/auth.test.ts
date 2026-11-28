import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { __resetAuthCoordinator, eraseLegacyAuthStorage, useAuthStore, wireAuthToApi } from './auth'

const pushMocks = vi.hoisted(() => ({ disableAll: vi.fn(async () => undefined), refreshForRole: vi.fn(async () => undefined) }))
vi.mock('../lib/push', () => ({
  disableAllWebPushRegistrations: pushMocks.disableAll,
  refreshWebPushForRole: pushMocks.refreshForRole,
}))

const session = { accessToken: 'acc-1', accessExpiresAt: new Date(Date.now() + 5 * 60_000).toISOString() }
const user = { id: 'u1', name: 'Ana', role: 'CUSTOMER' as const, status: 'ACTIVE' as const, phone: '44', email: 'ana@example.test' }
const verificationId = '123e4567-e89b-42d3-a456-426614174000'
const passwordSetupTicket = 'S'.repeat(43)

function mockFetchOnce(status: number, body: unknown) {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(body === null ? null : JSON.stringify(body), { status })))
}

beforeEach(() => {
  setActivePinia(createPinia())
  __resetAuthCoordinator()
  localStorage.clear()
  sessionStorage.clear()
  vi.restoreAllMocks()
  pushMocks.disableAll.mockClear()
  pushMocks.refreshForRole.mockClear()
})

describe('auth store (memory-only, cookie transport)', () => {
  it('login stores the session in memory only — no localStorage, no refresh token', async () => {
    mockFetchOnce(200, { user, ...session })
    const store = useAuthStore()
    await store.login('ana@email.com', 'senha123')
    expect(store.user?.name).toBe('Ana')
    expect(store.isAuthenticated).toBe(true)
    expect(store.accessToken).toBe('acc-1')
    expect(localStorage.getItem('delivery.auth')).toBeNull()
    expect(JSON.stringify(localStorage)).not.toContain('acc-1')
    const body = JSON.parse(String((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1]!.body))
    expect(body).toMatchObject({ email: 'ana@email.com', password: 'senha123' })
    expect(body).not.toHaveProperty('identifier')
  })

  it('login failure surfaces the error and stays logged out', async () => {
    mockFetchOnce(401, { error: 'Credenciais inválidas' })
    const store = useAuthStore()
    await expect(store.login('x@y.com', 'errada123')).rejects.toThrow('Credenciais inválidas')
    expect(store.isAuthenticated).toBe(false)
  })

  it('fails closed on a malformed successful login response', async () => {
    mockFetchOnce(200, {})
    const store = useAuthStore()
    await expect(store.login('x@y.com', 'senha123')).rejects.toThrow('Resposta de autenticação inválida')
    expect(store.isAuthenticated).toBe(false)
  })

  it('erases the legacy persisted key on startup', () => {
    localStorage.setItem('delivery.auth', JSON.stringify({ user, accessToken: 'x' }))
    eraseLegacyAuthStorage()
    expect(localStorage.getItem('delivery.auth')).toBeNull()
  })

  it('logout clears memory and calls the API with a CSRF header', async () => {
    // __Host- cookies cannot be set via document.cookie in jsdom (Secure rule); stub the getter.
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    mockFetchOnce(204, null)
    const store = useAuthStore()
    store.setSession({ user, ...session })
    await store.logout()
    expect(pushMocks.disableAll).toHaveBeenCalledOnce()
    expect(store.isAuthenticated).toBe(false)
    const call = (fetch as unknown as ReturnType<typeof vi.fn>).mock.calls[0]!
    const headers = new Headers(call[1]!.headers)
    expect(headers.get('X-CSRF-Token')).toBe('CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
  })

  it('does not block logout when push cleanup fails', async () => {
    pushMocks.disableAll.mockRejectedValueOnce(new Error('push unavailable'))
    mockFetchOnce(204, null)
    const store = useAuthStore()
    store.setSession({ user, ...session })
    await expect(store.logout()).resolves.toBeUndefined()
    expect(store.isAuthenticated).toBe(false)
  })

  it('does not claim logout when server revocation fails', async () => {
    // 503/expired-access/DB failure: the refresh cookie and server session are still
    // valid, so logout must rethrow and keep memory instead of faking success.
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    mockFetchOnce(503, { code: 'SESSION_REVOCATION_UNAVAILABLE' })
    const store = useAuthStore()
    store.setSession({ user, ...session })
    await expect(store.logout()).rejects.toBeTruthy()
    expect(store.isAuthenticated).toBe(true)
    expect(pushMocks.disableAll).not.toHaveBeenCalled()
  })

  it('does not disable Push when logout-all fails before revocation', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    mockFetchOnce(503, { code: 'SESSION_REVOCATION_UNAVAILABLE' })
    const store = useAuthStore()
    store.setSession({ user, ...session })
    await expect(store.logoutAll()).rejects.toBeTruthy()
    expect(store.isAuthenticated).toBe(true)
    expect(pushMocks.disableAll).not.toHaveBeenCalled()
  })

  it('refreshes an expired access token before logout', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    const refreshed = { user, accessToken: 'acc-fresh', accessExpiresAt: new Date(Date.now() + 300_000).toISOString() }
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(refreshed), { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)
    const store = useAuthStore()
    store.setSession({ user, accessToken: 'acc-old', accessExpiresAt: new Date(Date.now() - 1).toISOString() })
    await store.logout()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(String(fetchMock.mock.calls[0]![0])).toContain('/auth/refresh')
    expect(String(fetchMock.mock.calls[1]![0])).toContain('/auth/logout')
    expect(store.isAuthenticated).toBe(false)
  })

  it('keeps valid memory session on transient refresh failure', async () => {
    const store = useAuthStore()
    store.setSession({ user, ...session })
    mockFetchOnce(503, { code: 'SESSION_REVOCATION_UNAVAILABLE' })
    const outcome = await store.requestRefresh()
    expect(outcome.status).toBe('unavailable')
    expect(store.isAuthenticated).toBe(true)
  })

  it('startup restore uses coordinator collision handling', async () => {
    wireAuthToApi()
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'REFRESH_CONCURRENT' }), { status: 409 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'REFRESH_CONCURRENT' }), { status: 409 }))
    vi.stubGlobal('fetch', fetchMock)
    await useAuthStore().restore()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('rejects a Driver session at the Web store boundary', () => {
    const store = useAuthStore()
    expect(() => store.setSession({
      user: { ...user, role: 'DRIVER' }, accessToken: 'driver-token', accessExpiresAt: session.accessExpiresAt,
    })).toThrow()
  })

  it('changePassword replaces memory state and re-registers Push under the new session', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-delivery-web-csrf=CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC')
    mockFetchOnce(200, { user, ...session })
    const store = useAuthStore()
    await store.changePassword('senha-atual', 'nova-senha-super-1')
    expect(store.accessToken).toBe('acc-1')
    expect(pushMocks.refreshForRole).toHaveBeenCalledWith('CUSTOMER')
  })

  it('coalesces concurrent refreshes into a single call via the coordinator', async () => {
    wireAuthToApi()
    const store = useAuthStore()
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => new Response(JSON.stringify({ user, accessToken: 'acc-2', accessExpiresAt: session.accessExpiresAt }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    const results = await Promise.all([store.tryRefresh(), store.tryRefresh(), store.tryRefresh()])
    expect(results).toEqual([true, true, true])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(store.accessToken).toBe('acc-2')
    const body = String(fetchMock.mock.calls[0]![1]!.body)
    expect(JSON.parse(body)).toEqual({}) // refresh body is exactly {}
  })

  it('a 409 refresh is not treated as logout', async () => {
    const store = useAuthStore()
    store.setSession({ user, ...session })
    mockFetchOnce(409, { code: 'REFRESH_CONCURRENT' })
    const outcome = await store.requestRefresh()
    expect(outcome.status).toBe('concurrent')
    expect(store.isAuthenticated).toBe(true) // memory not cleared
  })

  it('a 401 refresh clears memory', async () => {
    const store = useAuthStore()
    store.setSession({ user, ...session })
    mockFetchOnce(401, { code: 'SESSION_INVALID' })
    const outcome = await store.requestRefresh()
    expect(outcome.status).toBe('unauthenticated')
    expect(store.isAuthenticated).toBe(false)
  })

  it('restore attempts one refresh and marks restored', async () => {
    mockFetchOnce(401, { code: 'SESSION_INVALID' })
    const store = useAuthStore()
    await store.restore()
    expect(store.restored).toBe(true)
    expect(store.isAuthenticated).toBe(false)
  })

  it('starts CUSTOMER registration without a session or stored secrets', async () => {
    const flow = { verificationId, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), resendAt: new Date(Date.now() + 60_000).toISOString() }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(flow), { status: 202 })))
    const store = useAuthStore()
    await expect(store.registerCustomer({
      name: 'Ana', email: 'ana@email.com', password: 'safe-pass-123', acceptedTerms: true, turnstileToken: 'register-token',
    })).resolves.toEqual(flow)
    expect(store.isAuthenticated).toBe(false)
    const stored = sessionStorage.getItem(`delivery.auth.verification.${verificationId}`)
    expect(stored).toBeTruthy()
    expect(stored).not.toContain('safe-pass-123')
  })

  it('persists CUSTOMER session in memory only after confirmation', async () => {
    sessionStorage.setItem(`delivery.auth.verification.${verificationId}`, JSON.stringify({ expiresAt: 'x', resendAt: 'y' }))
    mockFetchOnce(200, { kind: 'CUSTOMER_SESSION', user, ...session })
    const store = useAuthStore()
    await expect(store.confirmEmail(verificationId, '123456')).resolves.toMatchObject({ kind: 'CUSTOMER_SESSION' })
    expect(store.isAuthenticated).toBe(true)
    expect(localStorage.getItem('delivery.auth')).toBeNull()
    expect(sessionStorage.getItem(`delivery.auth.verification.${verificationId}`)).toBeNull()
  })

  it('keeps the STORE password-setup ticket only in Pinia memory', async () => {
    mockFetchOnce(200, { kind: 'PASSWORD_SETUP_REQUIRED', passwordSetupTicket, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() })
    const store = useAuthStore()
    await expect(store.confirmEmail(verificationId, '123456')).resolves.toMatchObject({ kind: 'PASSWORD_SETUP_REQUIRED' })
    expect(store.passwordSetupTicket).toBe(passwordSetupTicket)
    expect(store.isAuthenticated).toBe(false)
    expect(JSON.stringify(localStorage)).not.toContain(passwordSetupTicket)
    expect(JSON.stringify(sessionStorage)).not.toContain(passwordSetupTicket)
  })

  it('handles ADMIN email confirmation without a session', async () => {
    mockFetchOnce(200, { kind: 'EMAIL_VERIFIED' })
    const store = useAuthStore()
    await expect(store.confirmEmail(verificationId, '123456')).resolves.toEqual({ kind: 'EMAIL_VERIFIED' })
    expect(store.isAuthenticated).toBe(false)
    expect(store.passwordSetupTicket).toBeNull()
  })
})
