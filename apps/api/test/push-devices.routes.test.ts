import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createTestSession,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { pushDevices } from '../src/db/schema'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'

const env = {
  APP_ENV: 'local' as const,
  JWT_SECRET: 'test-secret',
  RATE_LIMIT_HMAC_SECRET: 'rate-secret',
  TURNSTILE_SECRET_KEY: 'turnstile-secret',
  TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173,http://localhost:5174',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
}

function post(token: string, client: 'CUSTOMER_WEB' | 'STORE_WEB' | 'DRIVER_WEB' | 'ADMIN_WEB', suffix: string) {
  return app.request('/me/push-devices', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      installationId: `browser-${suffix}`,
      client,
      fid: `fid_${suffix}_abcdefghijk`,
    }),
  }, env)
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('mounted /me route authorization', () => {
  it('enforces every role to Push client mapping', async () => {
    const customer = await createVerifiedTestUser({
      name: 'Customer', email: 'push-customer@test.local', role: 'CUSTOMER', status: 'ACTIVE',
    })
    const store = await createActiveStoreTestFixture({
      name: 'Push Store', slug: 'push-role-store', category: 'PIZZARIA',
      phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9,
      owner: { name: 'Owner', email: 'push-role-owner@test.local', password: 'senha123' },
    })
    const driver = await createVerifiedTestUser({
      name: 'Driver', email: 'push-role-driver@test.local', role: 'DRIVER', status: 'ACTIVE',
    })
    const admin = await createVerifiedTestUser({
      name: 'Admin', email: 'push-role-admin@test.local', role: 'ADMIN', status: 'ACTIVE',
    })
    const tokens = {
      CUSTOMER: await createTestSession({ sub: customer.id, role: 'CUSTOMER', name: 'Customer' }, env.JWT_SECRET),
      STORE: await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'Owner' }, env.JWT_SECRET),
      DRIVER: await createTestSession({ sub: driver.id, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET),
      ADMIN: await createTestSession({ sub: admin.id, role: 'ADMIN', name: 'Admin' }, env.JWT_SECRET),
    }
    const cases = [
      ['CUSTOMER', 'CUSTOMER_WEB', 201],
      ['CUSTOMER', 'STORE_WEB', 403],
      ['CUSTOMER', 'DRIVER_WEB', 403],
      ['STORE', 'CUSTOMER_WEB', 403],
      ['DRIVER', 'CUSTOMER_WEB', 403],
      ['ADMIN', 'ADMIN_WEB', 201],
      ['CUSTOMER', 'ADMIN_WEB', 403],
    ] as const
    for (const [role, client, expected] of cases) {
      expect((await post(tokens[role], client, `${role}-${client}`)).status).toBe(expected)
    }
  })

  it('lets Store and Driver register only their matching Push clients', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Push Store', slug: 'push-store', category: 'PIZZARIA',
      phone: '44999999999', city: 'C', addressText: 'Rua A', lat: -23.5, lng: -51.9,
      owner: { name: 'Owner', email: 'push-owner@test.local', password: 'senha123' },
    })
    const driver = await createVerifiedTestUser({
      name: 'Driver', email: 'push-driver@test.local', role: 'DRIVER', status: 'ACTIVE',
    })
    const storeToken = await createTestSession(
      { sub: store.ownerUserId, role: 'STORE', name: 'Owner' }, env.JWT_SECRET,
    )
    const driverToken = await createTestSession(
      { sub: driver.id, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET,
    )

    expect((await post(storeToken, 'STORE_WEB', 'store-1')).status).toBe(201)
    expect((await post(driverToken, 'DRIVER_WEB', 'driver-1')).status).toBe(201)
    expect((await post(storeToken, 'DRIVER_WEB', 'store-wrong')).status).toBe(403)
    expect((await post(driverToken, 'STORE_WEB', 'driver-wrong')).status).toBe(403)

    const devices = await testDb.select().from(pushDevices)
    expect(devices).toHaveLength(2)
    expect(devices.every((device) => device.enabled)).toBe(true)
  })

  it('keeps addresses CUSTOMER-only without intercepting another /me resource', async () => {
    const customerId = crypto.randomUUID()
    const storeId = crypto.randomUUID()
    const driverId = crypto.randomUUID()
    const customer = await createTestSession(
      { sub: customerId, role: 'CUSTOMER', name: 'Customer' }, env.JWT_SECRET,
    )
    const store = await createTestSession(
      { sub: storeId, role: 'STORE', name: 'Store' }, env.JWT_SECRET,
    )
    const driver = await createTestSession(
      { sub: driverId, role: 'DRIVER', name: 'Driver' }, env.JWT_SECRET,
    )

    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${customer}` },
    }, env)).status).toBe(200)
    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${store}` },
    }, env)).status).toBe(403)
    expect((await app.request('/me/addresses', {
      headers: { Authorization: `Bearer ${driver}` },
    }, env)).status).toBe(403)
    expect((await app.request('/me/push-devices', {}, env)).status).toBe(401)
  })
})
