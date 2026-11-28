import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest'
import { closeTestDb, migrateTestDb, testDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app, driverBrowserApp, webBrowserApp } from '../src/app'

const WEB_ORIGIN = 'http://localhost:5173'
const DRIVER_ORIGIN = 'http://localhost:5174'
const localEnv = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  ALLOWED_ORIGINS: `${WEB_ORIGIN},${DRIVER_ORIGIN}`,
  // Per-client-kind origin allowlists: each browser entrypoint trusts only its own host,
  // even though the shared public CORS list (ALLOWED_ORIGINS) still contains both.
  WEB_ALLOWED_ORIGINS: WEB_ORIGIN,
  DRIVER_ALLOWED_ORIGINS: DRIVER_ORIGIN,
}
const stagingEnv = { ...localEnv, APP_ENV: 'staging' as const }

const refresh = (target: typeof app, headers: Record<string, string>, env: object) =>
  target.request('/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' }, env)

beforeAll(migrateTestDb)
afterAll(closeTestDb)

describe('direct public transport', () => {
  it('rejects a browser session operation on the public app, even with a forged local header', async () => {
    const res = await refresh(app, { Origin: WEB_ORIGIN, 'x-delivery-local-client': 'WEB' }, stagingEnv)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ code: 'BROWSER_TRANSPORT_REQUIRED' })
  })

  it('honors the local header only under APP_ENV=local with the exact origin', async () => {
    // Correct local exception → transport accepted, then rejected for the missing cookie.
    const ok = await refresh(app, { Origin: WEB_ORIGIN, 'x-delivery-local-client': 'WEB' }, localEnv)
    expect(ok.status).toBe(401)
    // Wrong origin for the claimed client → no trusted transport.
    const wrongOrigin = await refresh(app, { Origin: DRIVER_ORIGIN, 'x-delivery-local-client': 'WEB' }, localEnv)
    expect(wrongOrigin.status).toBe(403)
  })
})

describe('named entrypoint apps', () => {
  it('accept the injected client kind with an exact origin and reject a cross-origin request', async () => {
    // Web app: trusted WEB injected; correct origin → transport ok (401 for missing cookie).
    expect((await refresh(webBrowserApp, { Origin: WEB_ORIGIN }, stagingEnv)).status).toBe(401)
    // Web app with the Driver origin → not an allowed exact origin for this request.
    expect((await refresh(webBrowserApp, { Origin: 'https://evil.example' }, stagingEnv)).status).toBe(403)
    // Driver app: trusted DRIVER_WEB injected; correct origin → transport ok.
    expect((await refresh(driverBrowserApp, { Origin: DRIVER_ORIGIN }, stagingEnv)).status).toBe(401)
  })

  it('isolates the two approved hosts: neither entrypoint accepts the sibling origin', async () => {
    // Staging ALLOWED_ORIGINS contains BOTH hosts, but each entrypoint must trust only its
    // own origin — otherwise the Web app would accept a Driver-origin request and vice versa.
    expect((await refresh(webBrowserApp, { Origin: DRIVER_ORIGIN }, stagingEnv)).status).toBe(403)
    expect((await refresh(driverBrowserApp, { Origin: WEB_ORIGIN }, stagingEnv)).status).toBe(403)
  })

  it('rejects an explicit cross-site Fetch Metadata signal', async () => {
    const res = await refresh(webBrowserApp, { Origin: WEB_ORIGIN, 'Sec-Fetch-Site': 'cross-site' }, stagingEnv)
    expect(res.status).toBe(403)
  })

  it('accepts exact Referer fallback only when Origin is absent', async () => {
    const fallback = await refresh(webBrowserApp, { Referer: `${WEB_ORIGIN}/login` }, stagingEnv)
    expect(fallback.status).toBe(401)

    const malformed = await refresh(webBrowserApp, { Referer: 'not a url' }, stagingEnv)
    expect(malformed.status).toBe(403)

    const foreign = await refresh(webBrowserApp, { Referer: 'https://evil.example/login' }, stagingEnv)
    expect(foreign.status).toBe(403)
  })
})
