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

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { app } from '../src/app'
import { orderItems, orders } from '../src/db/schema'

const env = {
  APP_ENV: 'local' as const, JWT_SECRET: 'test-secret', RATE_LIMIT_HMAC_SECRET: 'incident-routes-secret',
  TURNSTILE_SECRET_KEY: 'turnstile', TURNSTILE_EXPECTED_HOSTNAMES: 'localhost',
  ALLOWED_ORIGINS: 'http://localhost:5173', HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket, EVIDENCE_BUCKET: {} as R2Bucket,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

function request(path: string, init: RequestInit = {}, auth?: string) {
  return app.request(path, { ...init, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) } }, env)
}

async function setup() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    postDeliveryClaimDeadlineAt: new Date(Date.now() + 600_000), postDeliveryClaimWindowMinutes: 10,
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id, nameSnapshot: 'Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000,
  }).returning()
  const customerToken = await createTestSession({ sub: customer.id, role: 'CUSTOMER', name: 'C' }, env.JWT_SECRET)
  const storeToken = await createTestSession({ sub: store.ownerUserId, role: 'STORE', name: 'S' }, env.JWT_SECRET)
  return { store, customer, order: order!, item: item!, customerToken, storeToken }
}

const claimBody = (itemId: string, requestId = 'req-claim-1') => JSON.stringify({
  type: 'ITEM_MISSING', preference: 'REFUND', components: [{ kind: 'ITEM', orderItemId: itemId, quantity: 1 }], requestId,
})

describe('incident routes', () => {
  it('opens a claim as the customer and rejects a store actor', async () => {
    const f = await setup()
    const created = await request(`/orders/${f.order.id}/incidents/item-claim`, { method: 'POST', body: claimBody(f.item.id) }, f.customerToken)
    expect(created.status).toBe(201)
    expect(await created.json()).toMatchObject({ type: 'ITEM_MISSING', state: 'AWAITING_STORE' })

    const f2 = await setup()
    const forbidden = await request(`/orders/${f2.order.id}/incidents/item-claim`, { method: 'POST', body: claimBody(f2.item.id) }, f2.storeToken)
    expect(forbidden.status).toBe(403)
  })

  it('rejects a claim on another customer’s order (tenant isolation)', async () => {
    const f = await setup()
    const other = await createVerifiedTestUser({ name: 'Outro', email: `o-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
    const otherToken = await createTestSession({ sub: other.id, role: 'CUSTOMER', name: 'O' }, env.JWT_SECRET)
    const res = await request(`/orders/${f.order.id}/incidents/item-claim`, { method: 'POST', body: claimBody(f.item.id, 'req-other-1') }, otherToken)
    expect(res.status).toBe(403)
  })

  it('lists incidents and lets the Store contest the claim', async () => {
    const f = await setup()
    const created = await request(`/orders/${f.order.id}/incidents/item-claim`, { method: 'POST', body: claimBody(f.item.id) }, f.customerToken)
    const incident = await created.json() as { id: string }

    const list = await request(`/orders/${f.order.id}/incidents`, {}, f.customerToken)
    expect(list.status).toBe(200)
    expect((await list.json() as { incidents: unknown[] }).incidents).toHaveLength(1)

    const respond = await request(`/store/me/orders/${f.order.id}/incidents/${incident.id}/respond`, {
      method: 'POST', body: JSON.stringify({ decision: 'CONTEST', requestId: 'req-respond-1' }),
    }, f.storeToken)
    expect(respond.status).toBe(200)
    expect(await respond.json()).toMatchObject({ state: 'AWAITING_ADMIN' })
  })

  it('surfaces an awaiting item claim to the owning Store before the deadline', async () => {
    const f = await setup()
    const created = await request(`/orders/${f.order.id}/incidents/item-claim`, {
      method: 'POST',
      body: JSON.stringify({
        type: 'ITEM_DAMAGED', preference: 'REFUND',
        components: [{ kind: 'ITEM', orderItemId: f.item.id, quantity: 1 }],
        requestId: 'req-store-inbox-1',
      }),
    }, f.customerToken)
    expect(created.status).toBe(201)

    const operations = await request('/store/me/operations', {}, f.storeToken)
    expect(operations.status).toBe(200)
    const operationsBody = await operations.json() as {
      incidents: Array<{ id: string; orderId: string; type: string; state: string }>
    }
    expect(operationsBody.incidents).toEqual([
      expect.objectContaining({ id: expect.any(String), orderId: f.order.id, type: 'ITEM_DAMAGED', state: 'AWAITING_STORE' }),
    ])

    const detail = await request(`/store/me/orders/${f.order.id}/incidents`, {}, f.storeToken)
    expect(detail.status).toBe(200)
    const detailBody = await detail.json() as { incidents: Array<{ claimComponents?: Array<{ itemName: string; quantity: number }> }> }
    expect(detailBody.incidents[0]?.claimComponents).toEqual([
      expect.objectContaining({ itemName: 'Burger', optionLabel: null, quantity: 1 }),
    ])
  })

  it('does not let the Customer bypass the Store response by disputing immediately', async () => {
    const f = await setup()
    const created = await request(`/orders/${f.order.id}/incidents/item-claim`, { method: 'POST', body: claimBody(f.item.id) }, f.customerToken)
    const incident = await created.json() as { id: string }
    const disputed = await request(`/orders/${f.order.id}/incidents/${incident.id}/dispute`, {
      method: 'POST', body: JSON.stringify({ requestId: 'req-early-dispute' }),
    }, f.customerToken)
    expect(disputed.status).toBe(409)
  })

  it('returns 404 for unauthenticated private evidence reads', async () => {
    const res = await request(`/incident-evidence/${crypto.randomUUID()}`)
    expect(res.status).toBe(404)
  })
})
