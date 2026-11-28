import { defineStore } from 'pinia'
import { createBrowserSessionCoordinator, type BroadcastChannelLike, type BrowserSessionCoordinator } from '@delivery/shared'
import type { SecuritySnapshot, StepUpPurpose, StepUpResponse } from '@delivery/shared'
import { api, setTokenProvider, type ApiError } from '../lib/api'
import { readDriverCsrfToken } from '../lib/csrf'
import { disablePushRegistration, refreshPushRegistration } from '../lib/push'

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
type ConfirmationResult =
  | { kind: 'CUSTOMER_SESSION'; user: SessionUser; accessToken: string; accessExpiresAt: string }
  | { kind: 'DRIVER_PENDING_APPROVAL'; user: SessionUser }
type VerificationTiming = { expiresAt?: string; resendAt?: string }

const LEGACY_STORAGE_KEY = 'delivery.driver.auth'
const FLOW_PREFIX = 'delivery.driver.auth.verification.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function flowKey(verificationId: string) {
  if (!UUID.test(verificationId)) throw new Error('Fluxo de verificação inválido')
  return `${FLOW_PREFIX}${verificationId}`
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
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

export function eraseLegacyAuthStorage() {
  try {
    localStorage.removeItem(LEGACY_STORAGE_KEY)
  } catch {
    // storage may be unavailable
  }
}

function isDriverSession(value: unknown): value is BrowserSession {
  if (!value || typeof value !== 'object') return false
  const c = value as Partial<BrowserSession>
  return Boolean(c.user && c.user.role === 'DRIVER' && c.user.status === 'ACTIVE')
    && typeof c.accessToken === 'string' && c.accessToken.length > 0
    && typeof c.accessExpiresAt === 'string' && c.accessExpiresAt.length > 0
}

let coordinator: BrowserSessionCoordinator<BrowserSession> | null = null
let lastRefreshStatus: 'refreshed' | 'concurrent' | 'unauthenticated' | 'unavailable' = 'unavailable'

export function __resetAuthCoordinator() {
  coordinator?.close()
  coordinator = null
  lastRefreshStatus = 'unavailable'
}

function csrfHeaders(): Record<string, string> {
  const token = readDriverCsrfToken()
  return token ? { 'X-CSRF-Token': token } : {}
}

export const useAuthStore = defineStore('auth', {
  state: () => ({
    user: null as SessionUser | null,
    accessToken: null as string | null,
    accessExpiresAt: null as string | null,
    restored: false,
  }),
  getters: {
    isAuthenticated: (s) => Boolean(s.accessToken && s.user),
    role: (s) => s.user?.role ?? null,
  },
  actions: {
    setSession(r: BrowserSession) {
      // Driver app rejects any non-Driver session.
      if (!isDriverSession(r)) throw new Error('Esta conta não é de entregador')
      this.user = r.user
      this.accessToken = r.accessToken
      this.accessExpiresAt = r.accessExpiresAt
      coordinator?.broadcastLogin(r)
    },
    applyRemote(state: BrowserSession | null) {
      if (state && isDriverSession(state)) {
        this.user = state.user
        this.accessToken = state.accessToken
        this.accessExpiresAt = state.accessExpiresAt
      } else {
        this.clearMemory()
      }
    },
    clearMemory() {
      this.user = null
      this.accessToken = null
      this.accessExpiresAt = null
    },
    async login(email: string, password: string, turnstileToken?: string) {
      const r = await api<BrowserSession>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password, turnstileToken }) })
      this.setSession(r)
    },
    async registerDriver(input: { name: string; phone: string; email: string; password: string; acceptedTerms: boolean; turnstileToken: string; acceptPasswordRisk?: boolean }) {
      const flow = await api<VerificationFlow>('/auth/register', {
        method: 'POST', body: JSON.stringify({ ...input, role: 'DRIVER', acceptPasswordRisk: input.acceptPasswordRisk ?? false }),
      })
      saveVerificationTiming(flow)
      return flow
    },
    async confirmEmail(verificationId: string, code: string) {
      const result = await api<ConfirmationResult>('/auth/verification/confirm', {
        method: 'POST', body: JSON.stringify({ verificationId, code }),
      })
      if (result.kind !== 'DRIVER_PENDING_APPROVAL'
        || result.user.role !== 'DRIVER'
        || result.user.status !== 'PENDING_APPROVAL') {
        clearVerificationTiming(verificationId)
        throw new Error('Esta conta não é de entregador')
      }
      clearVerificationTiming(verificationId)
      return result
    },
    async resendEmail(verificationId: string, turnstileToken?: string) {
      const flow = await api<VerificationFlow>('/auth/verification/resend', {
        method: 'POST', body: JSON.stringify({ verificationId, turnstileToken }),
      })
      saveVerificationTiming(flow)
      return flow
    },
    async tryRefresh(): Promise<boolean> {
      if (!coordinator) return this.requestRefresh().then((o) => o.status === 'refreshed')
      return coordinator.refresh()
    },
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
    async restore(): Promise<void> {
      await this.tryRefresh().catch(() => false)
      this.restored = true
    },
    async logout() {
      // Require a confirmed server revocation BEFORE any local cleanup. Swallowing the
      // error would announce logout while the refresh cookie and server session stay
      // valid (expired access JWT, DB failure, 503), so a reload could re-authenticate.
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
      await disablePushRegistration().catch(() => undefined)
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
      await disablePushRegistration().catch(() => undefined)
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
      await refreshPushRegistration().catch(() => undefined)
    },
  },
})

function stepUpHeader(token?: string): Record<string, string> {
  return token ? { 'X-Session-Step-Up': token } : {}
}

export function wireAuthToApi() {
  const store = useAuthStore()
  const locks = typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined
  const createChannel = typeof BroadcastChannel !== 'undefined'
    ? (name: string) => new BroadcastChannel(name) as unknown as BroadcastChannelLike
    : undefined
  coordinator = createBrowserSessionCoordinator<BrowserSession>({
    channelName: 'delivery.driver.session',
    lockName: 'delivery.driver.refresh',
    requestRefresh: () => store.requestRefresh(),
    applyRemoteState: (state) => store.applyRemote(state),
    locks,
    createChannel,
  })
  coordinator.open()
  setTokenProvider({ getAccessToken: () => store.accessToken, tryRefresh: () => store.tryRefresh() })
}
