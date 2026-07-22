import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeTestDb, createTestSession, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'

const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'settings-test',
  TURNSTILE_SECRET_KEY: 'turnstile', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173', HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function token(role: 'ADMIN' | 'CUSTOMER' = 'ADMIN') {
  return createTestSession({ sub: crypto.randomUUID(), role, name: role }, env.JWT_SECRET)
}

function request(path: string, init: RequestInit = {}, auth?: string) {
  return app.request(path, { ...init, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } }, env)
}

describe('admin settings', () => {
  it('returns defaults and rejects non-admin/unknown keys', async () => {
    const unauth = await request('/admin/settings')
    expect(unauth.status).toBe(401)
    expect((await request('/admin/settings', {}, await token('CUSTOMER'))).status).toBe(403)
    const res = await request('/admin/settings', {}, await token())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ storeAcceptanceTimeoutMinutes: 10, delayedCancellationMinutes: 90, amendmentResponseTimeoutMinutes: 10, returnRouteBonusPercent: 50 })
    expect((await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ nope: 1 }) }, await token())).status).toBe(400)
  })

  it('updates settings and rejects empty/range-invalid patches', async () => {
    const admin = await token()
    expect((await request('/admin/settings', { method: 'PATCH', body: '{}' }, admin)).status).toBe(400)
    expect((await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ delayedCancellationMinutes: 0 }) }, admin)).status).toBe(400)
    const res = await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10, amendmentResponseTimeoutMinutes: 12 }) }, admin)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ storeAcceptanceTimeoutMinutes: 2, delayedCancellationMinutes: 10, amendmentResponseTimeoutMinutes: 12, returnRouteBonusPercent: 50 })
  })

  it('exposes and toggles generalPoolPickupProofRequired (default true)', async () => {
    const admin = await token()
    const initial = await request('/admin/settings', {}, admin)
    expect(await initial.json()).toMatchObject({ generalPoolPickupProofRequired: true })
    const off = await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ generalPoolPickupProofRequired: false }) }, admin)
    expect(off.status).toBe(200)
    expect(await off.json()).toMatchObject({ generalPoolPickupProofRequired: false })
    // wrong type rejected
    expect((await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ generalPoolPickupProofRequired: 'yes' }) }, admin)).status).toBe(400)
    const back = await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ generalPoolPickupProofRequired: true }) }, admin)
    expect(await back.json()).toMatchObject({ generalPoolPickupProofRequired: true })
  })

  it('exposes incident timers as null by default and sets/clears overrides within range', async () => {
    const admin = await token()
    const initial = await (await request('/admin/settings', {}, admin)).json()
    expect(initial).toMatchObject({ itemClaimWindowMinutes: null, driverNoShowMinutes: null, routeChangeResponseMinutes: null })
    // Out-of-range rejected (route-change global range is 1..15).
    expect((await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ routeChangeResponseMinutes: 99 }) }, admin)).status).toBe(400)
    const set = await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ driverNoShowMinutes: 7, itemClaimWindowMinutes: 4320 }) }, admin)
    expect(set.status).toBe(200)
    expect(await set.json()).toMatchObject({ driverNoShowMinutes: 7, itemClaimWindowMinutes: 4320 })
    const cleared = await request('/admin/settings', { method: 'PATCH', body: JSON.stringify({ driverNoShowMinutes: null }) }, admin)
    expect(await cleared.json()).toMatchObject({ driverNoShowMinutes: null })
  })
})
