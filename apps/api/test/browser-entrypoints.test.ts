import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import type { Env } from '../src/env'
import { closeTestDb, migrateTestDb, testDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { DriverBrowserApi, WebBrowserApi } from '../src/browser-entrypoints'

const WEB_ORIGIN = 'http://localhost:5173'
const DRIVER_ORIGIN = 'http://localhost:5174'
const env = {
  APP_ENV: 'staging' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  ALLOWED_ORIGINS: `${WEB_ORIGIN},${DRIVER_ORIGIN}`,
  // Per-client-kind exact-origin allowlists (each entrypoint trusts only its own host).
  WEB_ALLOWED_ORIGINS: WEB_ORIGIN,
  DRIVER_ALLOWED_ORIGINS: DRIVER_ORIGIN,
} as unknown as Env
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

function refreshRequest(origin: string) {
  return new Request('https://api.local/auth/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: '{}',
  })
}

beforeAll(migrateTestDb)
afterAll(closeTestDb)

describe('WebBrowserApi', () => {
  it('fixes a trusted client kind: accepts an allowed origin, rejects a foreign origin', async () => {
    const api = new WebBrowserApi(ctx, env)
    expect((await api.fetch(refreshRequest(WEB_ORIGIN))).status).toBe(401) // transport ok, no cookie
    expect((await api.fetch(refreshRequest('https://evil.example'))).status).toBe(403)
  })
})

describe('DriverBrowserApi', () => {
  it('fixes a trusted client kind: accepts an allowed origin, rejects a foreign origin', async () => {
    const api = new DriverBrowserApi(ctx, env)
    expect((await api.fetch(refreshRequest(DRIVER_ORIGIN))).status).toBe(401)
    expect((await api.fetch(refreshRequest('https://evil.example'))).status).toBe(403)
  })
})
