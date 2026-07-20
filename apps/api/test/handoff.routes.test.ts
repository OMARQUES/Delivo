import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeTestDb, createTestSession, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { PostgresRateLimiter } from '../src/security/rate-limit'
import { POLICIES } from '../src/security/rate-limit-policies'

const SECRET = Buffer.from(new Uint8Array(32).fill(6)).toString('base64url')
const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'handoff-routes-secret',
  TURNSTILE_SECRET_KEY: 'turnstile', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173', HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket, HANDOFF_CODE_SECRET: SECRET as string | undefined,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function customer() {
  const sub = crypto.randomUUID()
  const token = await createTestSession({ sub, role: 'CUSTOMER', name: 'Ana' }, env.JWT_SECRET)
  return { sub, token }
}

function req(path: string, init: RequestInit = {}, token?: string, overrideEnv = env) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', ...(init.headers as Record<string, string>) }
  if (token) headers.Authorization = `Bearer ${token}`
  return app.request(path, { ...init, headers }, overrideEnv)
}

describe('GET /me/handoff-code', () => {
  it('returns the fixed profile with a six-digit code', async () => {
    const { token } = await customer()
    const res = await req('/me/handoff-code', {}, token)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { mode: string; code: string; version: number }
    expect(body).toMatchObject({ mode: 'FIXED', version: 1 })
    expect(body.code).toMatch(/^\d{6}$/)
  })

  it('401 for anon, 403 for non-CUSTOMER', async () => {
    expect((await req('/me/handoff-code')).status).toBe(401)
    const storeToken = await createTestSession({ sub: crypto.randomUUID(), role: 'STORE', name: 'S' }, env.JWT_SECRET)
    expect((await req('/me/handoff-code', {}, storeToken)).status).toBe(403)
  })

  it('503 when the handoff secret is missing (no fallback)', async () => {
    const { token } = await customer()
    const res = await req('/me/handoff-code', {}, token, { ...env, HANDOFF_CODE_SECRET: undefined })
    expect(res.status).toBe(503)
  })
})

describe('PATCH /me/handoff-code/mode and POST rotate', () => {
  it('switches mode (code hidden in per-order) and rotates the fixed code', async () => {
    const { token } = await customer()
    const toPerOrder = await req('/me/handoff-code/mode', { method: 'PATCH', body: JSON.stringify({ mode: 'PER_ORDER' }) }, token)
    expect(toPerOrder.status).toBe(200)
    expect(await toPerOrder.json()).toMatchObject({ mode: 'PER_ORDER', code: null, version: 2 })

    // rotate is invalid while PER_ORDER
    expect((await req('/me/handoff-code/rotate', { method: 'POST', body: '{}' }, token)).status).toBe(409)

    const toFixed = await req('/me/handoff-code/mode', { method: 'PATCH', body: JSON.stringify({ mode: 'FIXED' }) }, token)
    expect(await toFixed.json()).toMatchObject({ mode: 'FIXED', version: 3 })

    const rotated = await req('/me/handoff-code/rotate', { method: 'POST', body: '{}' }, token)
    expect(rotated.status).toBe(200)
    expect(await rotated.json()).toMatchObject({ mode: 'FIXED', version: 4 })
  })

  it('rejects an invalid mode', async () => {
    const { token } = await customer()
    expect((await req('/me/handoff-code/mode', { method: 'PATCH', body: JSON.stringify({ mode: 'ROTATING' }) }, token)).status).toBe(400)
  })

  it('rate-limits profile changes per principal', async () => {
    const { sub, token } = await customer()
    const limiter = new PostgresRateLimiter(testDb, env.RATE_LIMIT_HMAC_SECRET)
    for (let i = 0; i < POLICIES.handoffProfileChangePrincipalHour.limit; i++) {
      await limiter.consume(POLICIES.handoffProfileChangePrincipalHour, sub)
    }
    const res = await req('/me/handoff-code/rotate', { method: 'POST', body: '{}' }, token)
    expect(res.status).toBe(429)
  })
})
