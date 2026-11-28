import { beforeAll, beforeEach, afterAll, describe, expect, it, vi } from 'vitest'
import { Hono } from 'hono'
import { and, desc, eq, isNull, sql } from 'drizzle-orm'
import { createActiveStoreTestFixture, createTestSession, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

const verifyTurnstileMock = vi.hoisted(() => vi.fn(async () => undefined))
const sendEmailMock = vi.hoisted(() => vi.fn(async () => ({ providerMessageId: 'email-test-id' })))
const hashPasswordCall = vi.hoisted(() => vi.fn())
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

vi.mock('../src/security/turnstile', async () => {
  const actual = await vi.importActual<typeof import('../src/security/turnstile')>('../src/security/turnstile')
  return {
    ...actual,
    createTurnstileVerifier: vi.fn(() => ({ verify: verifyTurnstileMock })),
  }
})

vi.mock('../src/email/resend-sender', async () => {
  const actual = await vi.importActual<typeof import('../src/email/resend-sender')>('../src/email/resend-sender')
  return { ...actual, createResendSender: vi.fn(() => ({ send: sendEmailMock })) }
})

vi.mock('../src/lib/password', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/password')>('../src/lib/password')
  return {
    ...actual,
    hashPassword: async (password: string, config: unknown) => {
      hashPasswordCall(password)
      return actual.hashPassword(password, config as never)
    },
  }
})

import { app } from '../src/app'
import { authMiddleware, requireRole } from '../src/middleware/auth'
import { errorHandler } from '../src/middleware/error-handler'
import { EmailDeliveryError } from '../src/email/resend-sender'
import {
  authActionTickets,
  authChallenges,
  authSessions,
  authProviders,
  emailOutbox,
  pendingRegistrations,
  refreshTokens,
  stores,
  users,
} from '../src/db/schema'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { POLICIES } from '../src/security/rate-limit-policies'
import { SecurityHttpError, TURNSTILE_INVALID_MESSAGE } from '../src/security/http'
import { hashPassword } from '../src/lib/password'
import { hashToken } from '../src/lib/tokens'
import { resolvePasswordHashConfig } from '../src/security/password-config'
import { deriveAuthCode } from '../src/security/auth-code'
import { provisionStoreWithOwner } from '../src/services/store-provisioning.service'

const ROUTE_TEST_PEPPER = routeTestPepper // base64url de 32 bytes (válido)
// Esta suíte injeta 1k iterações apenas para o pepper sentinela acima. O primitivo
// mantém cobertura dos parâmetros reais em password.test.ts; produção nunca recebe este mock.
const ROUTE_TEST_HASH_CONFIG = resolvePasswordHashConfig(ROUTE_TEST_PEPPER)
const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  PASSWORD_PEPPER_V1: ROUTE_TEST_PEPPER,
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RESEND_API_KEY: 're_test_key',
  AUTH_CODE_SECRET: 'route-auth-code-secret-with-32-bytes',
  EMAIL_FROM: 'Test <test@example.com>',
  PUBLIC_WEB_URL: 'http://localhost:5173/verificar-email',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}
const ana = {
  name: 'Ana',
  phone: '(44) 99999-8888',
  email: 'Ana@Email.com',
  password: 'safe customer password',
  role: 'CUSTOMER' as const,
  acceptedTerms: true,
  turnstileToken: 'turnstile-token',
}

type AuthBody = {
  user: { email: string | null; status: string; name: string; role: string }
  accessToken: string | null
  accessExpiresAt?: string
}

// SEC-SESSIONS-01: /auth/* requires trusted browser transport. In local tests we use
// the Vite proxy exception: exact Origin + the stripped local client header.
const WEB_ORIGIN = 'http://localhost:5173'
function browserHeaders(headers: Record<string, string> = {}): Record<string, string> {
  return { Origin: WEB_ORIGIN, 'x-delivery-local-client': 'WEB', ...headers }
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return app.request(
    path,
    { method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json', ...headers }), body: JSON.stringify(body) },
    env,
  )
}

function postWithEnv(path: string, body: unknown, overrides: Partial<typeof env>) {
  return app.request(
    path,
    { method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify(body) },
    { ...env, ...overrides },
  )
}

/** Collect all Set-Cookie name=value pairs from a response into a Cookie header string. */
function cookieHeaderFrom(...responses: Response[]): string {
  const jar = new Map<string, string>()
  for (const res of responses) {
    for (const raw of res.headers.getSetCookie?.() ?? []) {
      const [pair] = raw.split(';')
      const eq = pair!.indexOf('=')
      const name = pair!.slice(0, eq)
      const value = pair!.slice(eq + 1)
      if (value === '') jar.delete(name)
      else jar.set(name, value)
    }
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
}

function csrfFrom(cookieHeader: string, kind: 'web' | 'driver' = 'web'): string {
  const name = `__Host-delivery-${kind}-csrf`
  const match = cookieHeader.split('; ').find((c) => c.startsWith(`${name}=`))
  return match ? match.slice(name.length + 1) : ''
}

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  verifyTurnstileMock.mockReset()
  verifyTurnstileMock.mockResolvedValue(undefined)
  sendEmailMock.mockReset()
  sendEmailMock.mockResolvedValue({ providerMessageId: 'email-test-id' })
  hashPasswordCall.mockClear()
})
afterAll(closeTestDb)

async function seedAccount(input: Partial<{
  name: string
  email: string
  phone: string | null
  password: string
  role: 'CUSTOMER' | 'DRIVER'
  status: 'ACTIVE' | 'PENDING_APPROVAL' | 'BLOCKED'
}> = {}) {
  const values = {
    name: input.name ?? 'Ana',
    email: input.email ?? 'ana@email.com',
    phone: input.phone === undefined ? '44999998888' : input.phone,
    password: input.password ?? 'senha123',
    role: input.role ?? 'CUSTOMER',
    status: input.status ?? 'ACTIVE',
  }
  const [user] = await testDb.insert(users).values({
    name: values.name,
    email: values.email,
    phone: values.phone,
    role: values.role,
    status: values.status,
    emailVerifiedAt: new Date(),
    termsAcceptedAt: new Date(),
  }).returning()
  if (!user) throw new Error('verified account fixture was not created')
  await testDb.insert(authProviders).values({
    userId: user.id,
    provider: 'PASSWORD',
    passwordHash: await hashPassword(values.password, ROUTE_TEST_HASH_CONFIG),
  })
  hashPasswordCall.mockClear()
  return user
}

async function challengeAndCode(verificationId: string) {
  const [challenge] = await testDb.select().from(authChallenges).where(and(
    eq(authChallenges.pendingRegistrationId, verificationId),
    isNull(authChallenges.consumedAt),
    isNull(authChallenges.invalidatedAt),
  )).orderBy(desc(authChallenges.createdAt), desc(authChallenges.id)).limit(1)
  if (!challenge) throw new Error('registration challenge not found')
  const code = await deriveAuthCode(env.AUTH_CODE_SECRET, {
    challengeId: challenge.id,
    purpose: challenge.purpose,
  })
  return { challenge, code }
}

async function recoveryAndCode(email: string) {
  const started = await post('/auth/recovery/start', {
    email,
    turnstileToken: 'recovery-turnstile',
  })
  const flow = await started.json() as { recoveryId: string; expiresAt: string }
  const code = await deriveAuthCode(env.AUTH_CODE_SECRET, {
    challengeId: flow.recoveryId,
    purpose: 'PASSWORD_RECOVERY',
  })
  return { started, flow, code }
}

async function recoveryTicket(email: string) {
  const recovery = await recoveryAndCode(email)
  const verified = await post('/auth/recovery/verify', {
    recoveryId: recovery.flow.recoveryId,
    code: recovery.code,
  })
  return {
    ...recovery,
    verified,
    ticket: await verified.clone().json() as { resetTicket: string; expiresAt: string },
  }
}

async function storeActivationFlow() {
  const provisioned = await provisionStoreWithOwner(testDb, {
    name: 'Route Activation Store',
    slug: 'route-activation-store',
    category: 'OUTROS',
    phone: '44999990000',
    city: 'Maringá',
    addressText: 'Rua Route, 10',
    lat: -23.42,
    lng: -51.93,
    owner: { name: 'Route Owner', email: 'route-owner@example.test' },
  }, {
    authCodeSecret: env.AUTH_CODE_SECRET,
    jwtSecret: env.JWT_SECRET,
    requestId: '22222222-2222-4222-8222-222222222222',
  })
  const code = await deriveAuthCode(env.AUTH_CODE_SECRET, {
    challengeId: provisioned.verificationId,
    purpose: 'STORE_ACTIVATION',
  })
  return { ...provisioned, code }
}

describe('POST /auth/register', () => {
  it('fails closed on missing pepper before Turnstile, rate-limit mutation, hashing, or identity writes', async () => {
    const response = await postWithEnv('/auth/register', ana, { PASSWORD_PEPPER_V1: undefined })

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Serviço de senha temporariamente indisponível.',
      code: 'PASSWORD_SECURITY_UNAVAILABLE',
    })
    expect(verifyTurnstileMock).not.toHaveBeenCalled()
    expect(hashPasswordCall).not.toHaveBeenCalled()
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
    expect(await testDb.select().from(emailOutbox)).toHaveLength(0)
  })

  it('returns only a detached 202 verification flow', async () => {
    const res = await post('/auth/register', ana)
    expect(res.status).toBe(202)
    const body = await res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'resendAt', 'verificationId'])
    expect(body).not.toHaveProperty('user')
    expect(body).not.toHaveProperty('accessToken')
    expect(body).not.toHaveProperty('refreshToken')
    expect(await testDb.select().from(users)).toHaveLength(0)
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(1)
    expect(res.headers.get('cache-control')).toBe('no-store')
  })

  it('returns the same 202 shape for an existing account without pending state', async () => {
    await seedAccount()
    const res = await post('/auth/register', ana)
    expect(res.status).toBe(202)
    expect(Object.keys(await res.json() as object).sort()).toEqual(['expiresAt', 'resendAt', 'verificationId'])
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
  })

  it('returns generic validation for malformed bodies', async () => {
    const bad = await post('/auth/register', { name: 'x' })
    expect(bad.status).toBe(400)
    expect(await bad.json()).toMatchObject({ error: 'Validation failed' })
  })

  it('runs Turnstile before password hashing or identity writes', async () => {
    verifyTurnstileMock.mockRejectedValueOnce(
      new SecurityHttpError(403, 'TURNSTILE_INVALID', TURNSTILE_INVALID_MESSAGE),
    )

    const res = await post('/auth/register', { ...ana, email: 'blocked@example.test' })

    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: TURNSTILE_INVALID_MESSAGE, code: 'TURNSTILE_INVALID' })
    expect(verifyTurnstileMock).toHaveBeenCalledWith(expect.objectContaining({
      token: 'turnstile-token',
      remoteIp: '127.0.0.1',
      action: 'register',
    }))
    expect(hashPasswordCall).not.toHaveBeenCalled()
    const rows = await testDb.select({ id: users.id }).from(users).where(sql`lower(${users.email}) = 'blocked@example.test'`)
    expect(rows).toHaveLength(0)
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
  })

  it('runs rate limiting before Turnstile and password hashing', async () => {
    const limiter = new PostgresRateLimiter(testDb, env.RATE_LIMIT_HMAC_SECRET)
    for (let i = 0; i < POLICIES.registerIpHour.limit; i++) {
      await limiter.consume(POLICIES.registerIpHour, '127.0.0.1')
    }
    const res = await post('/auth/register', { ...ana, email: 'limited@example.test' })
    expect(res.status).toBe(429)
    expect(verifyTurnstileMock).not.toHaveBeenCalled()
    expect(hashPasswordCall).not.toHaveBeenCalled()
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
  })

  it('fails closed before password hashing or writes when email delivery is unavailable', async () => {
    const res = await postWithEnv('/auth/register', ana, { RESEND_API_KEY: undefined })
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({
      error: 'Serviço de email temporariamente indisponível.',
      code: 'EMAIL_DELIVERY_UNAVAILABLE',
    })
    expect(hashPasswordCall).not.toHaveBeenCalled()
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
  })

  it('warns on a known-risk password (409, generic) without hashing or identity writes', async () => {
    // Senha conhecida agora é AVISO anulável (não bloqueio de schema): 409 genérico,
    // sem hash, sem pending registration, sem email. Turnstile pode ter sido consumido.
    const res = await post('/auth/register', { ...ana, password: 'password' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'Esta senha já apareceu em listas de senhas conhecidas. Recomendamos escolher outra.',
      code: 'PASSWORD_RISK_ACKNOWLEDGEMENT_REQUIRED',
    })
    expect(hashPasswordCall).not.toHaveBeenCalled()
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(0)
    expect(await testDb.select().from(emailOutbox)).toHaveLength(0)
  })

  it('proceeds when the known-risk password is acknowledged', async () => {
    const res = await post('/auth/register', { ...ana, password: 'password', acceptPasswordRisk: true })
    expect(res.status).toBe(202)
    expect(await testDb.select().from(pendingRegistrations)).toHaveLength(1)
  })
})

describe('password warning OpenAPI contract', () => {
  it('documents generic 409 warnings and fail-closed 503 responses without risk details', async () => {
    const response = await app.request('/openapi.json', {}, env)
    expect(response.status).toBe(200)
    const document = await response.json() as {
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>
    }

    for (const path of ['/auth/register', '/auth/recovery/reset', '/auth/password-setup']) {
      expect(document.paths[path]?.post?.responses).toHaveProperty('409')
      expect(document.paths[path]?.post?.responses).toHaveProperty('503')
    }
    expect(document.paths['/auth/login']?.post?.responses).toHaveProperty('503')
    const serialized = JSON.stringify(document.paths)
    expect(serialized).not.toContain('KNOWN_LOCAL')
    expect(serialized).not.toContain('PWNED')
    expect(serialized).not.toContain('count')
  })
})

describe('POST /auth/verification/*', () => {
  it('confirms CUSTOMER with a discriminated session result', async () => {
    const started = await post('/auth/register', ana)
    const flow = await started.json() as { verificationId: string }
    const { code } = await challengeAndCode(flow.verificationId)

    const confirmed = await post('/auth/verification/confirm', { verificationId: flow.verificationId, code })
    expect(confirmed.status).toBe(200)
    const confirmedBody = await confirmed.json()
    expect(confirmedBody).toMatchObject({
      kind: 'CUSTOMER_SESSION',
      user: { email: 'ana@email.com', status: 'ACTIVE' },
      accessToken: expect.any(String),
      accessExpiresAt: expect.any(String),
    })
    // Refresh/CSRF travel only in cookies, never JSON.
    expect(confirmedBody).not.toHaveProperty('refreshToken')
    const confirmCookies = confirmed.headers.getSetCookie?.() ?? []
    expect(confirmCookies.some((c) => c.startsWith('__Host-delivery-web-refresh=') && /HttpOnly/i.test(c))).toBe(true)
    expect(confirmCookies.some((c) => c.startsWith('__Host-delivery-web-csrf='))).toBe(true)
    expect(confirmed.headers.get('cache-control')).toBe('no-store')
  })

  it('confirms DRIVER as pending approval without tokens', async () => {
    const started = await post('/auth/register', {
      ...ana,
      email: 'driver@example.test',
      phone: '44911111111',
      password: 'safe driver password',
      role: 'DRIVER',
    })
    const flow = await started.json() as { verificationId: string }
    const { code } = await challengeAndCode(flow.verificationId)
    const confirmed = await post('/auth/verification/confirm', { verificationId: flow.verificationId, code })
    expect(await confirmed.json()).toMatchObject({
      kind: 'DRIVER_PENDING_APPROVAL',
      user: { status: 'PENDING_APPROVAL' },
    })
  })

  it('confirms STORE by inferred purpose and returns only an ephemeral setup ticket', async () => {
    const flow = await storeActivationFlow()

    const confirmed = await post('/auth/verification/confirm', {
      verificationId: flow.verificationId,
      code: flow.code,
    })

    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toEqual({
      kind: 'PASSWORD_SETUP_REQUIRED',
      passwordSetupTicket: expect.any(String),
      expiresAt: expect.any(String),
    })
    expect(confirmed.headers.get('cache-control')).toBe('no-store')
    expect(await testDb.select().from(refreshTokens)).toHaveLength(0)
    expect((await testDb.select().from(users).where(eq(users.id, flow.owner.id)))[0])
      .toMatchObject({ status: 'PENDING_EMAIL', emailVerifiedAt: null })
    expect((await testDb.select().from(stores).where(eq(stores.id, flow.store.id)))[0]?.securityStatus)
      .toBe('PENDING_ACTIVATION')
  })

  it('sets initial STORE password through a strict ticket-only request without issuing a session', async () => {
    const flow = await storeActivationFlow()
    const confirmed = await post('/auth/verification/confirm', {
      verificationId: flow.verificationId,
      code: flow.code,
    })
    const activation = await confirmed.json() as { passwordSetupTicket: string }

    const extraSelector = await post('/auth/password-setup', {
      passwordSetupTicket: activation.passwordSetupTicket,
      newPassword: 'a strong store password',
      userId: flow.owner.id,
    })
    expect(extraSelector.status).toBe(400)

    const setup = await post('/auth/password-setup', {
      passwordSetupTicket: activation.passwordSetupTicket,
      newPassword: 'a strong store password',
    })
    expect(setup.status).toBe(204)
    expect(setup.headers.get('cache-control')).toBe('no-store')
    expect(await testDb.select().from(refreshTokens)).toHaveLength(0)
    expect(await testDb.select().from(authProviders).where(eq(authProviders.userId, flow.owner.id)))
      .toHaveLength(1)
  })

  it('rejects client-controlled verification purpose without consuming the challenge', async () => {
    const flow = await storeActivationFlow()

    const response = await post('/auth/verification/confirm', {
      verificationId: flow.verificationId,
      code: flow.code,
      purpose: 'ADMIN_ACTIVATION',
    })

    expect(response.status).toBe(400)
    const [challenge] = await testDb.select().from(authChallenges)
      .where(eq(authChallenges.id, flow.verificationId))
    expect(challenge?.consumedAt).toBeNull()
    expect(await testDb.select().from(authActionTickets)).toHaveLength(0)
  })

  it('separates malformed-code validation from valid-shape wrong-code errors', async () => {
    const started = await post('/auth/register', ana)
    const flow = await started.json() as { verificationId: string }
    const malformed = await post('/auth/verification/confirm', { verificationId: flow.verificationId, code: '12a456' })
    expect(malformed.status).toBe(400)
    const malformedBody = await malformed.json()
    expect(malformedBody).toMatchObject({ error: 'Validation failed' })
    expect(malformedBody).not.toHaveProperty('code')

    const { code } = await challengeAndCode(flow.verificationId)
    const wrong = `${code[0] === '0' ? '1' : '0'}${code.slice(1)}`
    const invalid = await post('/auth/verification/confirm', { verificationId: flow.verificationId, code: wrong })
    expect(invalid.status).toBe(400)
    expect(await invalid.json()).toMatchObject({ code: 'CODE_INVALID_OR_EXPIRED' })
  })

  it('resends with stable public flow ID and a replaced internal challenge', async () => {
    const started = await post('/auth/register', ana)
    const flow = await started.json() as { verificationId: string }
    const { challenge: oldChallenge } = await challengeAndCode(flow.verificationId)
    await testDb.update(authChallenges)
      .set({ createdAt: new Date(Date.now() - 61_000) })
      .where(eq(authChallenges.id, oldChallenge.id))

    const resent = await post('/auth/verification/resend', { verificationId: flow.verificationId })
    expect(resent.status).toBe(202)
    expect(await resent.json()).toMatchObject({ verificationId: flow.verificationId })
    const { challenge: replacement } = await challengeAndCode(flow.verificationId)
    expect(replacement.id).not.toBe(oldChallenge.id)
    expect(resent.headers.get('cache-control')).toBe('no-store')
  })
})

describe('POST /auth/recovery/*', () => {
  it('requires Turnstile at start before identity work', async () => {
    const response = await post('/auth/recovery/start', { email: 'missing@example.test' })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: 'Validation failed' })
    expect(verifyTurnstileMock).not.toHaveBeenCalled()
    expect(await testDb.select().from(authChallenges)).toHaveLength(0)
    expect(await testDb.select().from(emailOutbox)).toHaveLength(0)
  })

  it('returns the same detached 202 envelope for eligible and synthetic flows', async () => {
    await seedAccount({ email: 'eligible-recovery@example.test' })
    await seedAccount({ email: 'blocked-recovery@example.test', status: 'BLOCKED' })

    const responses = await Promise.all([
      post('/auth/recovery/start', {
        email: 'eligible-recovery@example.test',
        turnstileToken: 'recovery-turnstile',
      }),
      post('/auth/recovery/start', {
        email: 'blocked-recovery@example.test',
        turnstileToken: 'recovery-turnstile',
      }),
      post('/auth/recovery/start', {
        email: 'unknown-recovery@example.test',
        turnstileToken: 'recovery-turnstile',
      }),
    ])

    for (const response of responses) {
      expect(response.status).toBe(202)
      expect(Object.keys(await response.json() as object).sort()).toEqual(['expiresAt', 'recoveryId'])
      expect(response.headers.get('cache-control')).toBe('no-store')
    }
    expect(verifyTurnstileMock).toHaveBeenCalledTimes(3)
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    expect(await testDb.select().from(authChallenges)).toHaveLength(1)
  })

  it('fails closed on invalid email config only after abuse checks and before flow creation', async () => {
    await seedAccount({ email: 'config-recovery@example.test' })

    const response = await postWithEnv('/auth/recovery/start', {
      email: 'config-recovery@example.test',
      turnstileToken: 'recovery-turnstile',
    }, { RESEND_API_KEY: undefined })

    expect(response.status).toBe(503)
    expect(await response.json()).toEqual({
      error: 'Serviço de email temporariamente indisponível.',
      code: 'EMAIL_DELIVERY_UNAVAILABLE',
    })
    expect(verifyTurnstileMock).toHaveBeenCalledTimes(1)
    expect(await testDb.select().from(authChallenges)).toHaveLength(0)
  })

  it('dispatches only after commit and keeps 202 generic when the provider fails', async () => {
    await seedAccount({ email: 'dispatch-recovery@example.test' })
    sendEmailMock.mockImplementationOnce(async () => {
      expect(await testDb.select().from(authChallenges)).toHaveLength(1)
      expect(await testDb.select().from(emailOutbox)).toHaveLength(1)
      throw new EmailDeliveryError('PROVIDER_UNAVAILABLE', 'provider-secret-detail')
    })

    const known = await post('/auth/recovery/start', {
      email: 'dispatch-recovery@example.test',
      turnstileToken: 'recovery-turnstile',
    })
    const unknown = await post('/auth/recovery/start', {
      email: 'no-account@example.test',
      turnstileToken: 'recovery-turnstile',
    })

    expect(known.status).toBe(202)
    expect(unknown.status).toBe(202)
    expect(Object.keys(await known.json() as object).sort()).toEqual(['expiresAt', 'recoveryId'])
    expect(Object.keys(await unknown.json() as object).sort()).toEqual(['expiresAt', 'recoveryId'])
    expect(sendEmailMock).toHaveBeenCalledTimes(1)
    const [queued] = await testDb.select().from(emailOutbox)
    expect(queued).toMatchObject({ status: 'PENDING', failureClass: 'PROVIDER_UNAVAILABLE', attemptCount: 1 })
  })

  it('verifies a correct code into a reset ticket only', async () => {
    await seedAccount({ email: 'verify-recovery@example.test' })
    const { verified } = await recoveryTicket('verify-recovery@example.test')

    expect(verified.status).toBe(200)
    const body = await verified.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['expiresAt', 'resetTicket'])
    expect(body.resetTicket).toEqual(expect.stringMatching(/^[A-Za-z0-9_-]{43}$/))
    expect(body).not.toHaveProperty('user')
    expect(body).not.toHaveProperty('accessToken')
    expect(verified.headers.get('cache-control')).toBe('no-store')
  })

  it('maps synthetic, wrong, and expired verification to one stable code', async () => {
    const synthetic = await recoveryAndCode('synthetic-recovery@example.test')
    const syntheticResult = await post('/auth/recovery/verify', {
      recoveryId: synthetic.flow.recoveryId,
      code: synthetic.code,
    })
    const genericError = {
      error: 'Código inválido ou expirado.',
      code: 'CODE_INVALID_OR_EXPIRED',
    }
    expect(syntheticResult.status).toBe(400)
    expect(await syntheticResult.json()).toEqual(genericError)

    await seedAccount({ email: 'wrong-recovery@example.test' })
    const real = await recoveryAndCode('wrong-recovery@example.test')
    const wrong = await post('/auth/recovery/verify', {
      recoveryId: real.flow.recoveryId,
      code: real.code === '999999' ? '000000' : '999999',
    })
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toEqual(genericError)

    await testDb.update(authChallenges).set({ expiresAt: new Date(0) }).where(eq(authChallenges.id, real.flow.recoveryId))
    const expired = await post('/auth/recovery/verify', {
      recoveryId: real.flow.recoveryId,
      code: real.code,
    })
    expect(expired.status).toBe(400)
    expect(await expired.json()).toEqual(genericError)
  })

  it('resets with strict ticket-only identity input, returns 204, and rejects replay generically', async () => {
    const user = await seedAccount({ email: 'reset-route@example.test', password: 'old route password' })
    const { ticket } = await recoveryTicket(user.email)

    const selectorAttack = await post('/auth/recovery/reset', {
      resetTicket: ticket.resetTicket,
      newPassword: 'new route password',
      email: 'victim@example.test',
      userId: crypto.randomUUID(),
    })
    expect(selectorAttack.status).toBe(400)
    const [before] = await testDb.select().from(authActionTickets)
    expect(before?.consumedAt).toBeNull()

    const reset = await post('/auth/recovery/reset', {
      resetTicket: ticket.resetTicket,
      newPassword: 'new route password',
    })
    expect(reset.status).toBe(204)
    expect(await reset.text()).toBe('')
    expect(reset.headers.get('cache-control')).toBe('no-store')

    const replay = await post('/auth/recovery/reset', {
      resetTicket: ticket.resetTicket,
      newPassword: 'another route password',
    })
    expect(replay.status).toBe(400)
    expect(await replay.json()).toEqual({
      error: 'Fluxo inválido ou expirado.',
      code: 'FLOW_INVALID_OR_EXPIRED',
    })
  })

  it('returns stable policy rejection without consuming the reset ticket', async () => {
    const user = await seedAccount({
      email: 'driver-policy-recovery@example.test',
      role: 'DRIVER',
      status: 'PENDING_APPROVAL',
      password: 'safe existing driver password',
    })
    const { ticket } = await recoveryTicket(user.email)

    const response = await post('/auth/recovery/reset', {
      resetTicket: ticket.resetTicket,
      newPassword: 'shortpass',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({
      error: 'A senha não atende à política de segurança.',
      code: 'PASSWORD_POLICY_REJECTED',
    })
    const [stored] = await testDb.select().from(authActionTickets)
    expect(stored?.consumedAt).toBeNull()
  })
})

describe('POST /auth/login + GET /auth/me', () => {
  it('login → tokens → /me com bearer', async () => {
    await seedAccount()
    const login = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    expect(login.status).toBe(200)
    const loginBody = (await login.json()) as AuthBody
    expect(loginBody.user).not.toHaveProperty('tokenVersion')
    const { accessToken } = loginBody
    expect(loginBody).not.toHaveProperty('refreshToken')
    const me = await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${accessToken}` }) }, env)
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ name: 'Ana', role: 'CUSTOMER' })
  })
  it('/me sem token → 401; token inválido → 401; sem transporte confiável → 403', async () => {
    expect((await app.request('/auth/me', { headers: browserHeaders() }, env)).status).toBe(401)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: 'Bearer lixo' }) }, env)).status).toBe(401)
    // No trusted transport at all (public/direct) → rejected before auth.
    expect((await app.request('/auth/me', {}, env)).status).toBe(403)
  })
  it('login errado → 401 envelope', async () => {
    const res = await post('/auth/login', { email: 'x@y.com', password: 'senha123' })
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: 'Credenciais inválidas' })
  })
  it('rejects phone-shaped and legacy identifier login bodies', async () => {
    expect((await post('/auth/login', { email: '44999998888', password: 'senha123' })).status).toBe(400)
    expect((await post('/auth/login', { identifier: 'ana@email.com', password: 'senha123' })).status).toBe(400)
  })
  it('requires Turnstile after five failures, then allows a challenged attempt and clears failures after success', async () => {
    await seedAccount()
    for (const email of [' ANA@email.com ', 'Ana@Email.com', 'ana@email.com', 'ANA@EMAIL.COM', 'ana@email.com']) {
      const failed = await post('/auth/login', { email, password: 'errada123' })
      expect(failed.status).toBe(401)
    }

    const required = await post('/auth/login', { email: 'ana@email.com', password: 'errada123' })
    expect(required.status).toBe(403)
    expect(await required.json()).toEqual({
      error: 'Verificação de segurança necessária.',
      code: 'TURNSTILE_REQUIRED',
    })

    const challenged = await post('/auth/login', {
      email: 'ana@email.com',
      password: 'errada123',
      turnstileToken: 'login-token',
    })
    expect(challenged.status).toBe(401)
    expect(verifyTurnstileMock).toHaveBeenCalledWith(expect.objectContaining({
      token: 'login-token',
      remoteIp: '127.0.0.1',
      action: 'login',
    }))

    const success = await post('/auth/login', {
      email: 'ana@email.com',
      password: 'senha123',
      turnstileToken: 'login-token',
    })
    expect(success.status).toBe(200)

    const afterClear = await post('/auth/login', { email: 'ana@email.com', password: 'errada123' })
    expect(afterClear.status).toBe(401)
  })

  it('keeps the tenth failed login as 401 and rate-limits the following attempt', async () => {
    await seedAccount({ phone: '44911112222', email: 'cooldown@example.test' })
    for (let i = 0; i < 9; i++) {
      const failed = await post('/auth/login', {
        email: 'cooldown@example.test',
        password: 'errada123',
        turnstileToken: i >= 5 ? 'login-token' : undefined,
      })
      expect(failed.status).toBe(401)
    }

    const tenth = await post('/auth/login', {
      email: 'cooldown@example.test',
      password: 'errada123',
      turnstileToken: 'login-token',
    })
    expect(tenth.status).toBe(401)

    const blocked = await post('/auth/login', {
      email: 'cooldown@example.test',
      password: 'senha123',
      turnstileToken: 'login-token',
    })
    expect(blocked.status).toBe(429)
    expect(await blocked.json()).toEqual({
      error: 'Muitas tentativas. Tente novamente mais tarde.',
      code: 'RATE_LIMITED',
    })
  }, 30_000) // cada login errado faz uma derivação real de trabalho constante
})

describe('PATCH /auth/me/contact', () => {
  async function patchContact(token: string, body: unknown) {
    return app.request('/auth/me/contact', {
      method: 'PATCH',
      headers: browserHeaders({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }),
      body: JSON.stringify(body),
    }, env)
  }

  it('updates and clears only authenticated CUSTOMER contact with a minimal response', async () => {
    const customer = await seedAccount({ email: 'contact@example.test', phone: null })
    const token = await createTestSession(
      { sub: customer.id, role: 'CUSTOMER', name: customer.name },
      env.JWT_SECRET,
    )

    const updated = await patchContact(token, { phone: '(44) 99999-8888' })
    expect(updated.status).toBe(200)
    expect(await updated.json()).toEqual({ phone: '44999998888' })

    const cleared = await patchContact(token, { phone: null })
    expect(cleared.status).toBe(200)
    expect(await cleared.json()).toEqual({ phone: null })
    const [stored] = await testDb.select({ phone: users.phone }).from(users).where(eq(users.id, customer.id))
    expect(stored?.phone).toBeNull()
  })

  it('allows two CUSTOMER accounts to share one contact phone', async () => {
    const first = await seedAccount({ email: 'first-contact@example.test', phone: null })
    const second = await seedAccount({ email: 'second-contact@example.test', phone: null })
    const firstToken = await createTestSession({ sub: first.id, role: 'CUSTOMER', name: first.name }, env.JWT_SECRET)
    const secondToken = await createTestSession({ sub: second.id, role: 'CUSTOMER', name: second.name }, env.JWT_SECRET)

    expect((await patchContact(firstToken, { phone: '44999998888' })).status).toBe(200)
    expect((await patchContact(secondToken, { phone: '44999998888' })).status).toBe(200)
    const matching = await testDb.select({ id: users.id }).from(users).where(eq(users.phone, '44999998888'))
    expect(matching.map((row) => row.id).sort()).toEqual([first.id, second.id].sort())
  })

  it('rejects unauthenticated and non-CUSTOMER principals', async () => {
    expect((await app.request('/auth/me/contact', {
      method: 'PATCH', headers: browserHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ phone: null }),
    }, env)).status).toBe(401)

    const store = await createActiveStoreTestFixture({
      name: 'Contact Store', slug: 'contact-store', category: 'OUTROS', phone: '44900000000',
      city: 'Test', addressText: 'Test, 1', lat: -23.5, lng: -51.9,
      owner: { name: 'Store Owner', email: 'owner-contact@example.test', password: 'safe store password' },
    })
    const principals = [
      { sub: crypto.randomUUID(), role: 'DRIVER' as const, name: 'Driver' },
      { sub: crypto.randomUUID(), role: 'ADMIN' as const, name: 'Admin' },
      { sub: store.ownerUserId, role: 'STORE' as const, name: 'Store Owner' },
    ]
    for (const principal of principals) {
      const token = await createTestSession(principal, env.JWT_SECRET)
      expect((await patchContact(token, { phone: '44999998888' })).status).toBe(403)
    }
  })

  it('rejects attacker-controlled selectors without changing either account', async () => {
    const attacker = await seedAccount({ email: 'attacker-contact@example.test', phone: null })
    const victim = await seedAccount({ email: 'victim-contact@example.test', phone: '44911112222' })
    const token = await createTestSession({ sub: attacker.id, role: 'CUSTOMER', name: attacker.name }, env.JWT_SECRET)

    const response = await patchContact(token, { phone: '44999998888', userId: victim.id })
    expect(response.status).toBe(400)
    const rows = await testDb.select({ id: users.id, phone: users.phone }).from(users)
      .where(sql`${users.id} in (${attacker.id}, ${victim.id})`)
    expect(rows).toEqual(expect.arrayContaining([
      { id: attacker.id, phone: null },
      { id: victim.id, phone: '44911112222' },
    ]))
  })
})

describe('POST /auth/refresh + /auth/logout', () => {
  const REFRESH_NAME = '__Host-delivery-web-refresh='
  const refresh = (cookie: string, csrf: string) => app.request('/auth/refresh', {
    method: 'POST',
    headers: browserHeaders({ 'Content-Type': 'application/json', Cookie: cookie, 'X-CSRF-Token': csrf }),
    body: '{}',
  }, env)
  const rawRefreshFrom = (cookie: string) =>
    cookie.split('; ').find((c) => c.startsWith(REFRESH_NAME))!.slice(REFRESH_NAME.length)

  it('rotates the refresh cookie with a benign reuse grace; logout revokes the session', async () => {
    await seedAccount()
    const login = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    expect(login.status).toBe(200)
    const cookie = cookieHeaderFrom(login)
    const csrf = csrfFrom(cookie)
    expect(csrf).not.toBe('')

    const r1 = await refresh(cookie, csrf)
    expect(r1.status).toBe(200)
    const cookieAfterR1 = cookieHeaderFrom(login, r1)

    // Reuse the just-consumed original cookie inside the grace window → 409, no cookie.
    const reuse = await refresh(cookie, csrf)
    expect(reuse.status).toBe(409)
    expect(reuse.headers.getSetCookie?.() ?? []).toHaveLength(0)
    // Successor cookie still valid.
    expect((await refresh(cookieAfterR1, csrf)).status).toBe(200)
    // Missing CSRF header → 403.
    expect((await app.request('/auth/refresh', {
      method: 'POST', headers: browserHeaders({ 'Content-Type': 'application/json', Cookie: cookieAfterR1 }), body: '{}',
    }, env)).status).toBe(403)

    const login2 = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const cookie2 = cookieHeaderFrom(login2)
    const { accessToken: access3 } = (await login2.json()) as AuthBody
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${access3}` }) }, env)).status).toBe(200)
    const logout = await app.request('/auth/logout', {
      method: 'POST', headers: browserHeaders({ Authorization: `Bearer ${access3}`, Cookie: cookie2, 'X-CSRF-Token': csrfFrom(cookie2) }),
    }, env)
    expect(logout.status).toBe(204)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${access3}` }) }, env)).status).toBe(401)
    expect((await refresh(cookie2, csrfFrom(cookie2))).status).toBe(401)
  })

  it('revokes family when stored CSRF state is corrupt', async () => {
    await seedAccount()
    const login = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const cookie = cookieHeaderFrom(login)
    const csrf = csrfFrom(cookie)
    const { accessToken } = (await login.json()) as AuthBody
    const refreshToken = rawRefreshFrom(cookie)
    const [token] = await testDb.select().from(refreshTokens).where(eq(refreshTokens.tokenHash, await hashToken(refreshToken)))
    await testDb.update(authSessions).set({ csrfTokenHash: 'B'.repeat(43) })
      .where(eq(authSessions.id, token!.familyId))
    const response = await refresh(cookie, csrf)
    expect(response.status).toBe(403)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${accessToken}` }) }, env)).status).toBe(401)
    const [revoked] = await testDb.select({ revokedAt: authSessions.revokedAt })
      .from(authSessions).where(eq(authSessions.id, token!.familyId))
    expect(revoked?.revokedAt).not.toBeNull()
  })

  it('logout without CSRF is rejected and does not revoke', async () => {
    await seedAccount()
    const login = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const { accessToken } = (await login.json()) as AuthBody
    expect((await app.request('/auth/logout', {
      method: 'POST', headers: browserHeaders({ Authorization: `Bearer ${accessToken}` }),
    }, env)).status).toBe(403)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${accessToken}` }) }, env)).status).toBe(200)
  })

  it('logout-all invalidates every device immediately', async () => {
    await seedAccount()
    const first = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const second = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const cookieA = cookieHeaderFrom(first)
    const { accessToken: accessA } = (await first.json()) as AuthBody
    const { accessToken: accessB } = (await second.json()) as AuthBody

    expect((await app.request('/auth/logout-all', {
      method: 'POST', headers: browserHeaders({ Authorization: `Bearer ${accessA}`, Cookie: cookieA, 'X-CSRF-Token': csrfFrom(cookieA) }),
    }, env)).status).toBe(204)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${accessA}` }) }, env)).status).toBe(401)
    expect((await app.request('/auth/me', { headers: browserHeaders({ Authorization: `Bearer ${accessB}` }) }, env)).status).toBe(401)
  })

  it('concurrent refresh reuse is a benign race that spares the session family', async () => {
    await seedAccount()
    const login = await post('/auth/login', { email: 'ana@email.com', password: 'senha123' })
    const cookie = cookieHeaderFrom(login)
    const csrf = csrfFrom(cookie)
    const responses = await Promise.all([refresh(cookie, csrf), refresh(cookie, csrf)])
    expect(responses.filter((r) => r.status === 200)).toHaveLength(1)
    expect(responses.filter((r) => r.status === 409)).toHaveLength(1)
    const winner = responses.find((r) => r.status === 200)!
    const winnerCookie = cookieHeaderFrom(login, winner)
    expect((await refresh(winnerCookie, csrf)).status).toBe(200)
  })

  it('rate-limited refresh does not mark the token used or revoke its family', async () => {
    await seedAccount({ phone: '44922223333', email: 'refresh@example.test' })
    const login = await post('/auth/login', { email: 'refresh@example.test', password: 'senha123' })
    const cookie = cookieHeaderFrom(login)
    const limiter = new PostgresRateLimiter(testDb, env.RATE_LIMIT_HMAC_SECRET)
    for (let i = 0; i < POLICIES.refreshFingerprint10Minutes.limit; i++) {
      await limiter.consume(POLICIES.refreshFingerprint10Minutes, rawRefreshFrom(cookie))
    }

    const limited = await refresh(cookie, csrfFrom(cookie))

    expect(limited.status).toBe(429)
    const [row] = await testDb.select().from(refreshTokens).where(sql`${refreshTokens.tokenHash} is not null`).limit(1)
    expect(row?.usedAt).toBeNull()
    expect(row?.revokedAt).toBeNull()
  })
})

describe('requireRole unit', () => {
  const mini = new Hono<{ Bindings: typeof env; Variables: { auth?: unknown; db?: typeof testDb } }>()
  mini.onError(errorHandler)
  mini.use('*', async (c, next) => {
    c.set('db', testDb)
    await next()
  })
  mini.use('/admin/*', authMiddleware, requireRole('ADMIN'))
  mini.get('/admin/ping', (c) => c.json({ ok: true }))

  async function tokenFor(role: 'CUSTOMER' | 'ADMIN') {
    return createTestSession({ sub: crypto.randomUUID(), role, name: role }, env.JWT_SECRET)
  }

  it('403 wrong role, 200 right role', async () => {
    const cust = await tokenFor('CUSTOMER')
    const admin = await tokenFor('ADMIN')
    expect((await mini.request('/admin/ping', { headers: { Authorization: `Bearer ${cust}` } }, env)).status).toBe(403)
    expect((await mini.request('/admin/ping', { headers: { Authorization: `Bearer ${admin}` } }, env)).status).toBe(200)
  })
})
