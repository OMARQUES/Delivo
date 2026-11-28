import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'

const routeTestPepper = vi.hoisted(() => 'A'.repeat(43))
vi.mock('../src/security/password-config', async () => {
  const actual = await vi.importActual<typeof import('../src/security/password-config')>('../src/security/password-config')
  return {
    ...actual,
    resolvePasswordHashConfig: (value: string | undefined) => {
      const resolved = actual.resolvePasswordHashConfig(value)
      return value === routeTestPepper
        ? { ...resolved, currentIterations: 1_000, minimumAcceptedIterations: 1_000 }
        : resolved
    },
  }
})
vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { authProviders, authSessions } from '../src/db/schema'
import { hashPassword } from '../src/lib/password'
import { resolvePasswordHashConfig } from '../src/security/password-config'
import {
  closeTestDb,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'

const WEB_ORIGIN = 'http://localhost:5173'
const PEPPER = routeTestPepper
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  PASSWORD_PEPPER_V1: PEPPER,
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: WEB_ORIGIN,
  AUTH_CODE_SECRET: 'route-auth-code-secret-with-32-bytes',
} as unknown as Parameters<typeof app.request>[2]

const browserHeaders = (h: Record<string, string> = {}) => ({ Origin: WEB_ORIGIN, 'x-delivery-local-client': 'WEB', ...h })
const cookieHeaderFrom = (...responses: Response[]) => {
  const jar = new Map<string, string>()
  for (const res of responses) for (const raw of res.headers.getSetCookie?.() ?? []) {
    const pair = raw.split(';')[0]!
    const eq = pair.indexOf('=')
    const name = pair.slice(0, eq); const value = pair.slice(eq + 1)
    if (value === '') jar.delete(name); else jar.set(name, value)
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
}
const csrfFrom = (cookie: string) => {
  const m = cookie.split('; ').find((c) => c.startsWith('__Host-delivery-web-csrf='))
  return m ? m.slice('__Host-delivery-web-csrf='.length) : ''
}

const ROUTE_CONFIG = resolvePasswordHashConfig(PEPPER)
async function customer(email = `sm-${crypto.randomUUID()}@test.local`) {
  const user = await createVerifiedTestUser({ name: 'Ana', email, role: 'CUSTOMER' })
  // Hash under the same config the route resolves from env, so login verifies.
  await testDb.insert(authProviders).values({
    userId: user.id, provider: 'PASSWORD', passwordHash: await hashPassword('senha-forte-123', ROUTE_CONFIG),
  })
  return email
}
function login(email: string) {
  return app.request('/auth/login', {
    method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ email, password: 'senha-forte-123' }),
  }, env)
}
async function session(email: string) {
  const res = await login(email)
  const cookie = cookieHeaderFrom(res)
  const body = (await res.json()) as { accessToken: string }
  return { cookie, csrf: csrfFrom(cookie), accessToken: body.accessToken }
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('GET /auth/security', () => {
  it('returns only the caller sessions, marks current, exposes no raw UA/IP/hash', async () => {
    const email = await customer()
    const s1 = await session(email)
    await session(email) // second active session
    const res = await app.request('/auth/security', { headers: browserHeaders({ Authorization: `Bearer ${s1.accessToken}` }) }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { sessions: Array<{ current: boolean }>, recentAuthenticationUntil: string | null }
    expect(body.sessions.length).toBe(2)
    expect(body.sessions.filter((x) => x.current)).toHaveLength(1)
    expect(body.recentAuthenticationUntil).not.toBeNull()
    expect(JSON.stringify(body)).not.toMatch(/Mozilla|token_hash|csrf/i)
  })

  it('excludes a session past its idle expiry from the active list', async () => {
    const email = await customer()
    const s1 = await session(email)
    const s2 = await session(email)
    const s2Sid = JSON.parse(atob(s2.accessToken.split('.')[1]!)).sid as string
    // Expire the other session by idle window; keep created<=authenticated<=lastActivity<=idle
    // (auth_sessions_time_order) with idle still in the past. It is not revoked, only stale.
    const past = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
    await testDb.update(authSessions).set({
      createdAt: past, authenticatedAt: past, lastActivityAt: past,
      idleExpiresAt: new Date(past.getTime() + 1000),
    }).where(eq(authSessions.id, s2Sid))
    const res = await app.request('/auth/security', { headers: browserHeaders({ Authorization: `Bearer ${s1.accessToken}` }) }, env)
    const body = await res.json() as { sessions: Array<{ id: string }> }
    expect(body.sessions).toHaveLength(1)
    expect(body.sessions.some((x) => x.id === s2Sid)).toBe(false)
  })
})

describe('DELETE /auth/sessions/{id}', () => {
  it('revokes another session with recent auth, is non-enumerating, and refuses the current session', async () => {
    const email = await customer()
    const a = await session(email)
    const b = await session(email)
    // Revoke b's session from a, using b's session id decoded from its access token sid.
    const bSid = JSON.parse(atob(b.accessToken.split('.')[1]!)).sid as string
    const del = await app.request(`/auth/sessions/${bSid}`, {
      method: 'DELETE', headers: browserHeaders({ Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie }),
    }, env)
    expect(del.status).toBe(204)
    // b can no longer use its access token.
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${b.accessToken}` }) }, env)).status).toBe(401)
    // Unknown/cross id → non-enumerating 204.
    const unknown = await app.request(`/auth/sessions/${crypto.randomUUID()}`, {
      method: 'DELETE', headers: browserHeaders({ Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie }),
    }, env)
    expect(unknown.status).toBe(204)
    // Current session → conflict.
    const aSid = JSON.parse(atob(a.accessToken.split('.')[1]!)).sid as string
    const conflict = await app.request(`/auth/sessions/${aSid}`, {
      method: 'DELETE', headers: browserHeaders({ Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie }),
    }, env)
    expect(conflict.status).toBe(409)
  })

  it('requires recent auth or a step-up grant when the session is stale', async () => {
    const email = await customer()
    const a = await session(email)
    const b = await session(email)
    const bSid = JSON.parse(atob(b.accessToken.split('.')[1]!)).sid as string
    // Age a's session past the recent-auth window (keep createdAt<=authenticatedAt<=activity).
    const past = new Date(Date.now() - 11 * 60 * 1000)
    const aSid = JSON.parse(atob(a.accessToken.split('.')[1]!)).sid as string
    await testDb.update(authSessions).set({ createdAt: past, authenticatedAt: past }).where(eq(authSessions.id, aSid))
    const stale = await app.request(`/auth/sessions/${bSid}`, {
      method: 'DELETE', headers: browserHeaders({ Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie }),
    }, env)
    expect(stale.status).toBe(428)

    // Obtain a purpose-bound grant and retry.
    const stepUp = await app.request('/auth/step-up', {
      method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json', Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie }),
      body: JSON.stringify({ currentPassword: 'senha-forte-123', purpose: 'SESSION_REVOKE' }),
    }, env)
    expect(stepUp.status).toBe(200)
    const grant = (await stepUp.json()) as { stepUpToken: string }
    const retry = await app.request(`/auth/sessions/${bSid}`, {
      method: 'DELETE', headers: browserHeaders({ Authorization: `Bearer ${a.accessToken}`, 'X-CSRF-Token': a.csrf, Cookie: a.cookie, 'X-Session-Step-Up': grant.stepUpToken }),
    }, env)
    expect(retry.status).toBe(204)
  })
})

describe('POST /auth/password/change', () => {
  it('rejects a wrong current password and rotates the family on success', async () => {
    const email = await customer()
    const s = await session(email)
    const wrong = await app.request('/auth/password/change', {
      method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.accessToken}`, 'X-CSRF-Token': s.csrf, Cookie: s.cookie }),
      body: JSON.stringify({ currentPassword: 'errada-errada', newPassword: 'outra-senha-longa-1' }),
    }, env)
    expect(wrong.status).toBe(403)

    const ok = await app.request('/auth/password/change', {
      method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json', Authorization: `Bearer ${s.accessToken}`, 'X-CSRF-Token': s.csrf, Cookie: s.cookie }),
      body: JSON.stringify({ currentPassword: 'senha-forte-123', newPassword: 'outra-senha-longa-1' }),
    }, env)
    expect(ok.status).toBe(200)
    const okBody = await ok.json()
    expect(okBody).not.toHaveProperty('refreshToken')
    expect((ok.headers.getSetCookie?.() ?? []).some((c) => c.startsWith('__Host-delivery-web-refresh='))).toBe(true)
    // Old access token is invalid (version bumped); old password no longer logs in.
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${s.accessToken}` }) }, env)).status).toBe(401)
    expect((await login(email)).status).toBe(401)
  })
})
