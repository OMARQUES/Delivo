import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActiveStoreTestFixture, type StoreFixtureInput, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { inArray } from 'drizzle-orm'
import { app } from '../src/app'
import { createTestSession, createVerifiedTestAccount } from './helpers/test-db'
import { users } from '../src/db/schema'

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'driver-routes-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(new Uint8Array(32).fill(3)).toString('base64url') as string | undefined,
}

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444', city: 'C',
  addressText: 'Rua A, 1', lat: -23.55, lng: -51.9,
  owner: { name: 'João', email: 'joao@email.com', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let driverId: string
let driverToken: string
let customerToken: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  await createActiveStoreTestFixture(storeInput)
  const customer = await createVerifiedTestAccount(testDb, ana, env.JWT_SECRET)
  customerToken = customer.accessToken!
  const d1 = await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, env.JWT_SECRET)
  driverId = d1.user.id
  await testDb.update(users).set({ status: 'ACTIVE' }).where(inArray(users.id, [driverId]))
  driverToken = await createTestSession({ sub: driverId, role: 'DRIVER', name: 'Duda' }, env.JWT_SECRET)
})
afterAll(closeTestDb)

function req(path: string, init: RequestInit = {}, token = driverToken) {
  return app.request(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
  }, env)
}

// The driver's fulfillment surface (opportunities, active work, pickup, deliver, problems) is
// job/task-centric and covered by driver-delivery-jobs.routes, driver-operations.routes and the
// custody-handoff suites. This file keeps the non-fulfillment identity/context surface.
describe('driver identity + context via HTTP', () => {
  it('saves and clears driver pix key', async () => {
    const save = await req('/driver/me/pix-key', { method: 'PATCH', body: JSON.stringify({ pixKey: 'driver@pix.com' }) })
    expect(save.status).toBe(200)
    expect(((await save.json()) as { pixKey: string }).pixKey).toBe('driver@pix.com')

    const clear = await req('/driver/me/pix-key', { method: 'PATCH', body: JSON.stringify({ pixKey: null }) })
    expect(clear.status).toBe(200)
    expect(((await clear.json()) as { pixKey: string | null }).pixKey).toBeNull()
  })

  it('serves a session context snapshot with profile, links, authorizations and recent shifts', async () => {
    const res = await req('/driver/context', {}, driverToken)
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body).toHaveProperty('isAvailable')
    expect('activeShift' in body).toBe(true)
    expect(Array.isArray(body.links)).toBe(true)
    expect(Array.isArray(body.authorizations)).toBe(true)
    expect(Array.isArray(body.recentShifts)).toBe(true)
  })

  it('rejects anonymous and non-driver callers on the driver surface', async () => {
    expect((await app.request('/driver/context', {}, env)).status).toBe(401)
    expect((await req('/driver/context', {}, customerToken)).status).toBe(403)
  })
})
