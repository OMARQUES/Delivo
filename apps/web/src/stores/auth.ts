import { defineStore } from 'pinia'
import { createBrowserSessionCoordinator, type BrowserSessionCoordinator, type BroadcastChannelLike } from '@delivery/shared'
import { normalizePassword, passwordCodePointLength } from '@delivery/shared'
import type { SecuritySnapshot, StepUpPurpose, StepUpResponse } from '@delivery/shared'
import { api, setTokenProvider, type ApiError } from '../lib/api'
import { readWebCsrfToken } from '../lib/csrf'
import { disableAllWebPushRegistrations, refreshWebPushForRole } from '../lib/push'

export type SessionUser = {
  id: string
  name: string
  role: 'CUSTOMER' | 'STORE' | 'DRIVER' | 'ADMIN'
  status: 'ACTIVE' | 'PENDING_EMAIL' | 'PENDING_APPROVAL' | 'BLOCKED'
  phone: string | null
  email: string
}

/** Frozen browser session response — refresh/CSRF are cookies, never JSON. */
export type BrowserSession = { user: SessionUser; accessToken: string; accessExpiresAt: string }
export type VerificationFlow = { verificationId: string; expiresAt: string; resendAt: string }
export type ConfirmationResult =
  | { kind: 'CUSTOMER_SESSION'; user: SessionUser; accessToken: string; accessExpiresAt: string }
  | { kind: 'DRIVER_PENDING_APPROVAL'; user: SessionUser }
  | { kind: 'EMAIL_VERIFIED' }
  | { kind: 'PASSWORD_SETUP_REQUIRED'; passwordSetupTicket: string; expiresAt: string }

type VerificationTiming = { expiresAt?: string; resendAt?: string }

// Legacy pre-cookie key, erased unconditionally on startup.
const LEGACY_STORAGE_KEY = 'delivery.auth'
const FLOW_PREFIX = 'delivery.auth.verification.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function isBrowserSession(value: unknown): value is BrowserSession {
  if (!value || typeof value !== 'object') return false
  const c = value as Partial<BrowserSession>
  return Boolean(c.user
    && c.user.status === 'ACTIVE'
    && (c.user.role === 'CUSTOMER' || c.user.role === 'STORE' || c.user.role === 'ADMIN'))
    && typeof c.accessToken === 'string' && c.accessToken.length > 0
    && typeof c.accessExpiresAt === 'string' && c.accessExpiresAt.length > 0
}

function flowKey(verificationId: string) {
  if (!UUID.test(verificationId)) throw new Error('Fluxo de verificação inválido')
  return `${FLOW_PREFIX}${verificationId}`
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function exactKeys(value: object, allowed: readonly string[]): boolean {
  const expected = new Set(allowed)
  return Object.keys(value).length === expected.size && Object.keys(value).every((key) => expected.has(key))
}

function assertConfirmationResult(value: unknown): ConfirmationResult {
  if (!value || typeof value !== 'object') throw new Error('Resposta de verificação inválida')
  const result = value as Partial<ConfirmationResult> & Record<string, unknown>
  if (result.kind === 'CUSTOMER_SESSION') {
    if (!exactKeys(result, ['kind', 'user', 'accessToken', 'accessExpiresAt']) || !isBrowserSession(result)) {
      throw new Error('Resposta de verificação inválida')
    }
    return result as Extract<ConfirmationResult, { kind: 'CUSTOMER_SESSION' }>
  }
  if (result.kind === 'DRIVER_PENDING_APPROVAL') {
    const user = result.user as SessionUser | undefined
    if (!exactKeys(result, ['kind', 'user']) || user?.role !== 'DRIVER' || user.status !== 'PENDING_APPROVAL') {
      throw new Error('Resposta de verificação inválida')
    }
    return result as Extract<ConfirmationResult, { kind: 'DRIVER_PENDING_APPROVAL' }>
  }
  if (result.kind === 'EMAIL_VERIFIED') {
    if (!exactKeys(result, ['kind'])) throw new Error('Resposta de verificação inválida')
    return { kind: result.kind }
  }
  if (result.kind === 'PASSWORD_SETUP_REQUIRED') {
    if (
      !exactKeys(result, ['kind', 'passwordSetupTicket', 'expiresAt'])
      || typeof result.passwordSetupTicket !== 'string'
      || result.passwordSetupTicket.length < 40
      || result.passwordSetupTicket.length > 512
      || !validTimestamp(result.expiresAt)
      || Date.parse(result.expiresAt) <= Date.now()
    ) throw new Error('Resposta de verificação inválida')
    return result as Extract<ConfirmationResult, { kind: 'PASSWORD_SETUP_REQUIRED' }>
  }
  throw new Error('Resposta de verificação inválida')
}

export function saveVerificationTiming(flow: VerificationFlow) {
  if (!validTimestamp(flow.expiresAt) || !validTimestamp(flow.resendAt)) {
    throw new Error('Fluxo de verificação inválido')
  }
  sessionStorage.setItem(flowKey(flow.verificationId), JSON.stringify({ expiresAt: flow.expiresAt, resendAt: flow.resendAt }))
}

export function loadVerificationTiming(verificationId: string): VerificationTiming | null {
  try {
    const raw = sessionStorage.getItem(flowKey(verificationId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as VerificationTiming
    return {
      expiresAt: validTimestamp(parsed.expiresAt) ? parsed.expiresAt : undefined,
      resendAt: validTimestamp(parsed.resendAt) ? parsed.resendAt : undefined,
    }
  } catch {
    return null
  }
}

export function deferVerificationResend(verificationId: string, resendAt: string) {
  if (!validTimestamp(resendAt)) return
  const current = loadVerificationTiming(verificationId) ?? {}
  sessionStorage.setItem(flowKey(verificationId), JSON.stringify({ ...current, resendAt }))
}

export function clearVerificationTiming(verificationId: string) {
  try {
    sessionStorage.removeItem(flowKey(verificationId))
  } catch {
    // invalid public flow IDs never become storage keys
  }
}

/** Erase any pre-cookie persisted auth. Called unconditionally on startup. */
export function eraseLegacyAuthStorage() {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // storage may be unavailable; nothing to erase
  }
}

let coordinator: BrowserSessionCoordinator<BrowserSession> | null = null
let lastRefreshStatus: 'refreshed' | 'concurrent' | 'unauthenticated' | 'unavailable' = 'unavailable'

/** Test-only: drop the module coordinator so suites do not leak state across cases. */
export function __resetAuthCoordinator() {
  coordinator?.close()
  coordinator = null
  lastRefreshStatus = 'unavailable'
}

function csrfHeaders(): Record<string, string> {
  const token = readWebCsrfToken()
  return token ? { 'X-CSRF-Token': token } : {}
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as SessionUser | null,
    accessToken: null as string | null,
    accessExpiresAt: null as string | null,
    /** True once the startup restore attempt has resolved (guards the router). */
    restored: false,
    // Raw setup ticket is deliberately memory-only. Never persist this state.
    passwordSetupTicket: null as string | null,
    passwordSetupExpiresAt: null as string | null,
  }),
  getters: {
    isAuthenticated: (s) => Boolean(s.accessToken && s.user),
    role: (s) => s.user?.role ?? null,
  },
  actions: {
    setSession(r: BrowserSession) {
      if (!isBrowserSession(r)) throw new Error('Resposta de autenticação inválida')
      this.user = r.user
      this.accessToken = r.accessToken
      this.accessExpiresAt = r.accessExpiresAt
    },
    async replaceSession(r: BrowserSession) {
      if (this.user && (this.user.id !== r.user.id || this.user.role !== r.user.role)) {
        await disableAllWebPushRegistrations().catch(() => undefined)
      }
      this.setSession(r)
      coordinator?.broadcastLogin(r)
    },
    /** Apply session state broadcast by another tab (no HTTP). */
    applyRemote(state: BrowserSession | null) {
      if (state && isBrowserSession(state)) this.setSession(state)
      else this.clearMemory()
    },
    clearMemory() {
      this.user = null
      this.accessToken = null
      this.accessExpiresAt = null
      this.clearPasswordSetup()
    },
    clearPasswordSetup() {
      this.passwordSetupTicket = null
      this.passwordSetupExpiresAt = null
    },
    async login(email: string, password: string, turnstileToken?: string) {
      const r = await api<BrowserSession>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password, turnstileToken }) })
      await this.replaceSession(r)
    },
    async registerCustomer(input: { name: string; phone?: string; email: string; password: string; acceptedTerms: boolean; turnstileToken: string; acceptPasswordRisk?: boolean }) {
      const flow = await api<VerificationFlow>('/auth/register', {
        method: 'POST',
        body: JSON.stringify({ ...input, phone: input.phone?.trim() || undefined, role: 'CUSTOMER', acceptPasswordRisk: input.acceptPasswordRisk ?? false }),
      })
      saveVerificationTiming(flow)
      return flow
    },
    async confirmEmail(verificationId: string, code: string) {
      this.clearPasswordSetup()
      const result = assertConfirmationResult(await api<unknown>('/auth/verification/confirm', {
        method: 'POST', body: JSON.stringify({ verificationId, code }),
      }))
      if (result.kind === 'CUSTOMER_SESSION') {
        if (result.user.role !== 'CUSTOMER') throw new Error('Resposta de autenticação inválida')
        await this.replaceSession(result)
      } else if (result.kind === 'PASSWORD_SETUP_REQUIRED') {
        this.passwordSetupTicket = result.passwordSetupTicket
        this.passwordSetupExpiresAt = result.expiresAt
      }
      clearVerificationTiming(verificationId)
      return result
    },
    async setupInitialPassword(newPassword: string, acceptPasswordRisk = false): Promise<void> {
      const expiresAt = this.passwordSetupExpiresAt ? Date.parse(this.passwordSetupExpiresAt) : Number.NaN
      if (!this.passwordSetupTicket || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        this.clearPasswordSetup()
        throw new Error('Fluxo inválido ou expirado.')
      }
      const normalizedPassword = normalizePassword(newPassword)
      const passwordLength = passwordCodePointLength(normalizedPassword)
      if (passwordLength < 15 || passwordLength > 128) throw new Error('Senha deve ter de 15 a 128 caracteres.')
      await api<void>('/auth/password-setup', {
        method: 'POST',
        body: JSON.stringify({ passwordSetupTicket: this.passwordSetupTicket, newPassword: normalizedPassword, acceptPasswordRisk }),
      })
      this.clearPasswordSetup()
    },
    async resendEmail(verificationId: string, turnstileToken?: string) {
      const flow = await api<VerificationFlow>('/auth/verification/resend', {
        method: 'POST', body: JSON.stringify({ verificationId, turnstileToken }),
      })
      saveVerificationTiming(flow)
      return flow
    },
    async updateContactPhone(phone: string | null) {
      if (!this.user || this.user.role !== 'CUSTOMER') throw new Error('Sessão de cliente necessária')
      const response = await api<{ phone: string | null }>('/auth/me/contact', {
        method: 'PATCH', headers: csrfHeaders(), body: JSON.stringify({ phone }),
      })
      this.user = { ...this.user, phone: response.phone }
      return response.phone
    },
    /** Single refresh attempt via the multi-tab coordinator. */
    async tryRefresh(): Promise<boolean> {
      if (!coordinator) return this.requestRefresh().then((o) => o.status === 'refreshed')
      return coordinator.refresh()
    },
    /** The coordinator's refresh worker: cookie rotation with an exact {} body + CSRF. */
    async requestRefresh(): Promise<{ status: 'refreshed'; state: BrowserSession } | { status: 'concurrent' } | { status: 'unauthenticated' } | { status: 'unavailable' }> {
      try {
        const r = await api<BrowserSession>('/auth/refresh', { method: 'POST', headers: csrfHeaders(), body: JSON.stringify({}) })
        this.setSession(r)
        lastRefreshStatus = 'refreshed'
        return { status: 'refreshed', state: r }
      } catch (error) {
        const apiError = error as ApiError
        if (apiError.status === 409) {
          lastRefreshStatus = 'concurrent'
          return { status: 'concurrent' }
        }
        if ((apiError.status === 401)
          || (apiError.status === 403 && apiError.code === 'CSRF_INVALID')) {
          lastRefreshStatus = 'unauthenticated'
          this.clearMemory()
          return { status: 'unauthenticated' }
        }
        lastRefreshStatus = 'unavailable'
        return { status: 'unavailable' }
      }
    },
    /** Startup restore: one refresh attempt so an authenticated reload skips the login redirect. */
    async restore(): Promise<void> {
      await this.tryRefresh().catch(() => false)
      this.restored = true
    },
    async logout() {
      // Require a confirmed server revocation BEFORE any local cleanup. Swallowing the
      // error would announce logout while the refresh cookie and server session stay
      // valid (expired access JWT, DB failure, 503), so a reload could re-authenticate.
      // Let the failure propagate; the caller keeps the session and can retry.
      const expiresAt = this.accessExpiresAt ? Date.parse(this.accessExpiresAt) : Number.NaN
      if (!this.accessToken || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        const refreshed = await this.tryRefresh()
        if (!refreshed) {
          if (lastRefreshStatus === 'unauthenticated') return
          throw new Error('Não foi possível validar a sessão. Tente novamente.')
        }
      }
      try {
        await api('/auth/logout', { method: 'POST', headers: csrfHeaders() })
      } catch (error) {
        const apiError = error as ApiError
        if (!((apiError.status === 401) && (apiError.code === 'SESSION_INVALID' || apiError.code === 'SESSION_EXPIRED'))) throw error
        const refreshed = await this.tryRefresh()
        if (!refreshed) {
          if (lastRefreshStatus === 'unauthenticated') return
          throw error
        }
        await api('/auth/logout', { method: 'POST', headers: csrfHeaders() })
      }
      await disableAllWebPushRegistrations().catch(() => undefined)
      this.clearMemory()
      coordinator?.broadcastLogout()
    },
    // --- SEC-SESSIONS-01 session/security management ---
    loadSecurity(): Promise<SecuritySnapshot> {
      return api<SecuritySnapshot>('/auth/security')
    },
    stepUp(currentPassword: string, purpose: StepUpPurpose): Promise<StepUpResponse> {
      return api<StepUpResponse>('/auth/step-up', {
        method: 'POST', headers: csrfHeaders(), body: JSON.stringify({ currentPassword, purpose }),
      })
    },
    async revokeSession(sessionId: string, stepUpToken?: string): Promise<void> {
      await api(`/auth/sessions/${sessionId}`, { method: 'DELETE', headers: { ...csrfHeaders(), ...stepUpHeader(stepUpToken) } })
    },
    async logoutAll(stepUpToken?: string): Promise<void> {
      await api('/auth/logout-all', { method: 'POST', headers: { ...csrfHeaders(), ...stepUpHeader(stepUpToken) } })
      await disableAllWebPushRegistrations().catch(() => undefined)
      this.clearMemory()
      coordinator?.broadcastLogout()
    },
    async changePassword(currentPassword: string, newPassword: string, acceptPasswordRisk = false): Promise<void> {
      const r = await api<BrowserSession>('/auth/password/change', {
        method: 'POST', headers: csrfHeaders(),
        body: JSON.stringify({ currentPassword, newPassword, acceptPasswordRisk }),
      })
      this.setSession(r)
      // The old session (and its Push binding) was revoked; re-register under the new one.
      await refreshWebPushForRole(r.user.role).catch(() => undefined)
    },
  },
})

function stepUpHeader(token?: string): Record<string, string> {
  return token ? { 'X-Session-Step-Up': token } : {}
}

/** Wire the store to the API client and the multi-tab coordinator (call once in main.ts). */
export function wireAuthToApi() {
  const store = useAuthStore()
  const locks = typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined
  const createChannel = typeof BroadcastChannel !== 'undefined'
    ? (name: string) => new BroadcastChannel(name) as unknown as BroadcastChannelLike
    : undefined
  coordinator = createBrowserSessionCoordinator<BrowserSession>({
    channelName: 'delivery.web.session',
    lockName: 'delivery.web.refresh',
    requestRefresh: () => store.requestRefresh(),
    applyRemoteState: (state) => store.applyRemote(state),
    locks,
    createChannel,
  })
  coordinator.open()
  setTokenProvider({ getAccessToken: () => store.accessToken, tryRefresh: () => store.tryRefresh() })
}
