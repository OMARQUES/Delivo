import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createTestSession,
  createVerifiedTestAccount,
  migrateTestDb,
  type StoreFixtureInput,
  testDb,
  truncateAll,
} from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { createOrder } from '../src/services/order.service'
import { orders, orderHandoffEvents, users } from '../src/db/schema'

const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'admin-handoff-rate',
  TURNSTILE_SECRET_KEY: 't', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost', ALLOWED_ORIGINS: 'http://localhost:5173',
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive, BUCKET: {} as R2Bucket,
}

const storeInput: StoreFixtureInput = {
  name: 'Pizzaria', slug: 'pizzaria', category: 'PIZZARIA', phone: '4433334444', city: 'C',
  addressText: 'Rua A, 1', lat: -23.55, lng: -51.9, owner: { name: 'João', email: 'joao@admin-handoff.test', password: 'senha123' },
}
const ana = { name: 'Ana', phone: '44999998888', password: 'senha123', role: 'CUSTOMER' as const, acceptedTerms: true as const }

let storeId: string
let customerId: string
let driverId: string
let adminToken: string

beforeAll(migrateTestDb)
beforeEach(async () => {
  await truncateAll()
  storeId = (await createActiveStoreTestFixture(storeInput)).id
  const { updateStore } = await import('../src/services/store.service')
  await updateStore(testDb, storeId, {
    openingHours: Array.from({ length: 7 }, (_, dow) => ({ dow, open: '00:00', close: '23:59' })),
    deliveryFeeMode: 'FIXED', deliveryFixedFeeCents: 500,
  })
  const { createAddress } = await import('../src/services/address.service')
  const { createCategory, createProduct } = await import('../src/services/catalog.service')
  customerId = (await createVerifiedTestAccount(testDb, ana, env.JWT_SECRET)).user.id
  await createAddress(testDb, customerId, { addressText: 'Rua B, 22', lat: -23.56, lng: -51.9 })
  const cat = await createCategory(testDb, storeId, { name: 'Pizzas' })
  await createProduct(testDb, storeId, { categoryId: cat.id, name: 'Pizza', basePriceCents: 3000, isAvailable: true })
  driverId = (await createVerifiedTestAccount(testDb, { ...ana, name: 'Duda', phone: '44911111111', role: 'DRIVER' }, env.JWT_SECRET)).user.id
  const adminId = (await createVerifiedTestAccount(testDb, { ...ana, name: 'Adm', phone: '44900000000', role: 'DRIVER' }, env.JWT_SECRET)).user.id
  await testDb.update(users).set({ role: 'ADMIN', status: 'ACTIVE' }).where(eq(users.id, adminId))
  adminToken = await createTestSession({ sub: adminId, role: 'ADMIN', name: 'Adm' }, env.JWT_SECRET)
})
afterAll(closeTestDb)

function req(path: string, init: RequestInit = {}, token = adminToken) {
  return app.request(path, { ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) } }, env)
}

async function outForDeliveryOrder() {
  const { order } = await createOrder(testDb, customerId, {
    storeSlug: 'pizzaria', fulfillment: 'DELIVERY',
    addressId: (await testDb.query.customerAddresses.findFirst())!.id,
    paymentMethod: 'CASH',
    items: [{ productId: (await testDb.query.products.findFirst())!.id, quantity: 1, selections: [] }],
    idempotencyKey: crypto.randomUUID(),
  })
  await testDb.update(orders).set({ status: 'OUT_FOR_DELIVERY', driverId, driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500 }).where(eq(orders.id, order.id))
  return order.id
}

describe('admin handoff override', () => {
  it('ADMIN-only; overrides an OUT_FOR_DELIVERY order with an audit row', async () => {
    const orderId = await outForDeliveryOrder()
    // support view (no code/PII)
    const view = await req(`/admin/orders/${orderId}/handoff`)
    expect(view.status).toBe(200)
    const body = await view.json() as Record<string, unknown>
    expect(body).toMatchObject({ status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', hasDriver: true })
    expect(JSON.stringify(body)).not.toMatch(/code|pin|token/i)

    const override = await req(`/admin/orders/${orderId}/handoff/override`, {
      method: 'POST', body: JSON.stringify({ reason: 'TECHNICAL_FAILURE', note: 'Cliente confirmou por telefone, app fora do ar.' }),
    })
    expect(override.status).toBe(200)
    const overrideBody = await override.json() as Record<string, unknown>
    expect(overrideBody).toMatchObject({ id: orderId, status: 'DELIVERED', fulfillment: 'DELIVERY' })
    expect(overrideBody).not.toHaveProperty('addressText')
    expect(overrideBody).not.toHaveProperty('taxId')
    expect(overrideBody).not.toHaveProperty('customerId')
    expect(overrideBody).not.toHaveProperty('driverId')
    expect((await testDb.select().from(orders).where(eq(orders.id, orderId)))[0]!.status).toBe('DELIVERED')
    const audit = await testDb.select().from(orderHandoffEvents).where(eq(orderHandoffEvents.orderId, orderId))
    expect(audit.some((a) => a.kind === 'OVERRIDE' && a.reason === 'TECHNICAL_FAILURE')).toBe(true)
  })

  it('rejects non-admin roles and a too-short note', async () => {
    const orderId = await outForDeliveryOrder()
    const customerToken = await createTestSession({ sub: customerId, role: 'CUSTOMER', name: 'Ana' }, env.JWT_SECRET)
    expect((await req(`/admin/orders/${orderId}/handoff/override`, { method: 'POST', body: JSON.stringify({ reason: 'OTHER', note: 'x'.repeat(20) }) }, customerToken)).status).toBe(403)
    expect((await req(`/admin/orders/${orderId}/handoff/override`, { method: 'POST', body: JSON.stringify({ reason: 'OTHER', note: 'curto' }) })).status).toBe(400)
  })
})
