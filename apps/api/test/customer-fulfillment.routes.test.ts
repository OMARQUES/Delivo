import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createActiveStoreTestFixture, migrateTestDb, truncateAll, testDb, closeTestDb } from './helpers/test-db'

vi.mock('../src/db/client', async () => {
  const actual = await vi.importActual<typeof import('../src/db/client')>('../src/db/client')
  return { ...actual, createDb: () => ({ db: testDb, client: { end: async () => {} } }) }
})

import { eq } from 'drizzle-orm'
import { app } from '../src/app'
import { createTestSession, createVerifiedTestUser } from './helpers/test-db'
import {
  customerAddresses, deliveryAssignmentTasks, deliveryAssignments, deliveryJobTasks, deliveryJobs,
  fulfillmentAddressChangeTasks, fulfillmentIncidents, fulfillmentTaskItems, fulfillmentTasks,
  orderItems, orders, stores,
} from '../src/db/schema'

const env = {
  JWT_SECRET: 'test-secret',
  ALLOWED_ORIGINS: 'http://localhost:5173',
  RATE_LIMIT_HMAC_SECRET: 'customer-fulfillment-secret',
  APP_ENV: 'local' as const,
  HYPERDRIVE: { connectionString: 'unused' } as Hyperdrive,
  BUCKET: {} as R2Bucket,
  HANDOFF_CODE_SECRET: Buffer.from(new Uint8Array(32).fill(3)).toString('base64url') as string | undefined,
}

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string
let customerToken: string
let driverId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const customer = await createVerifiedTestUser({ name: 'Ana', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
  customerToken = await createTestSession({ sub: customerId, role: 'CUSTOMER', name: 'Ana' }, env.JWT_SECRET)
  driverId = (await createVerifiedTestUser({ name: 'Duda', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })).id
})

function h(token = customerToken) {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': crypto.randomUUID(),
  }
}

async function deliveredTaskWithItem() {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id, productId: null, nameSnapshot: 'Pizza', quantity: 1,
    unitPriceCents: 2000, totalCents: 2000,
  }).returning()
  const [task] = await testDb.insert(fulfillmentTasks).values({
    orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'DELIVERED',
    closedAt: new Date(), claimWindowUntil: new Date(Date.now() + 60 * 60_000),
  }).returning()
  const [line] = await testDb.insert(fulfillmentTaskItems).values({
    taskId: task!.id, orderItemId: item!.id, quantity: 1, nameSnapshot: 'Pizza', unitValueCents: 2000,
  }).returning()
  return { orderId: order!.id, taskId: task!.id, taskItemId: line!.id }
}

describe('customer fulfillment routes', () => {
  it('requires auth', async () => {
    const { orderId } = await deliveredTaskWithItem()
    expect((await app.request(`/orders/${orderId}/fulfillment-incidents`, {}, env)).status).toBe(401)
  })

  it('lists claimable delivered tasks inside the claim window', async () => {
    const t = await deliveredTaskWithItem()
    const res = await app.request(`/orders/${t.orderId}/fulfillment-incidents`, { headers: h() }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { incidents: unknown[]; claimableTasks: { taskId: string }[] }
    expect(body.claimableTasks.map((x) => x.taskId)).toContain(t.taskId)
  })

  it('opens an item claim on a delivered task and surfaces it as a customer incident', async () => {
    const t = await deliveredTaskWithItem()
    const created = await app.request(`/orders/${t.orderId}/incident-drafts`, {
      method: 'POST', headers: h(),
      body: JSON.stringify({
        taskId: t.taskId,
        type: 'ITEM_MISSING', preference: 'REFUND',
        components: [{ fulfillmentTaskItemId: t.taskItemId, quantity: 1 }],
      }),
    }, env)
    expect(created.status).toBe(201)
    const draft = await created.json() as { id: string }
    expect(await testDb.select().from(fulfillmentIncidents)).toHaveLength(0)

    const submitted = await app.request(`/incident-drafts/${draft.id}/submit`, {
      method: 'POST',
      headers: h(),
    }, env)
    expect(submitted.status).toBe(200)

    const [incident] = await testDb.select().from(fulfillmentIncidents).where(eq(fulfillmentIncidents.orderId, t.orderId))
    expect(incident).toMatchObject({ family: 'ITEM_CLAIM', type: 'ITEM_MISSING', visibility: 'CUSTOMER' })

    const read = await app.request(`/orders/${t.orderId}/fulfillment-incidents`, { headers: h() }, env)
    const body = await read.json() as { incidents: { type: string }[] }
    expect(body.incidents.map((i) => i.type)).toContain('ITEM_MISSING')
  })

  it("refuses another customer's task", async () => {
    const t = await deliveredTaskWithItem()
    const other = await createVerifiedTestUser({ name: 'Bia', email: `b-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
    const otherToken = await createTestSession({ sub: other.id, role: 'CUSTOMER', name: 'Bia' }, env.JWT_SECRET)
    const res = await app.request(`/orders/${t.orderId}/incident-drafts`, {
      method: 'POST', headers: h(otherToken),
      body: JSON.stringify({
        taskId: t.taskId,
        type: 'ITEM_MISSING', preference: 'REFUND',
        components: [{ fulfillmentTaskItemId: t.taskItemId, quantity: 1 }],
      }),
    }, env)
    expect(res.status).toBe(404)
  })

  it('proposes an address change for the order tasks in route', async () => {
    await testDb.update(stores).set({
      deliveryFeeMode: 'FIXED',
      deliveryFixedFeeCents: 700,
      deliveryMaxKm: 100,
    }).where(eq(stores.id, storeId))
    const [order] = await testDb.insert(orders).values({
      storeId, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY',
      idempotencyKey: crypto.randomUUID(), lateCancellationEligibleAt: new Date(Date.now() - 60_000),
    }).returning()
    const [task] = await testDb.insert(fulfillmentTasks).values({
      orderId: order!.id, storeId, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE',
      destAddressText: 'Rua Antiga',
    }).returning()
    const [job] = await testDb.insert(deliveryJobs).values({ storeId, status: 'IN_ROUTE', target: 'GENERAL' }).returning()
    await testDb.insert(deliveryJobTasks).values({ jobId: job!.id, taskId: task!.id })
    const [assignment] = await testDb.insert(deliveryAssignments).values({
      jobId: job!.id, driverUserId: driverId, status: 'ACTIVE', assignmentMode: 'GENERAL_POOL',
    }).returning()
    await testDb.insert(deliveryAssignmentTasks).values({ assignmentId: assignment!.id, taskId: task!.id, payCents: 500 })
    const [addr] = await testDb.insert(customerAddresses).values({
      userId: customerId, label: 'Nova', addressText: 'Rua Nova', lat: -23.3, lng: -46.4,
    }).returning()

    const tampered = await app.request(`/orders/${order!.id}/address-change`, {
      method: 'POST', headers: h(), body: JSON.stringify({ addressId: addr!.id, newPayCents: 800 }),
    }, env)
    expect(tampered.status).toBe(400)

    const res = await app.request(`/orders/${order!.id}/address-change`, {
      method: 'POST', headers: h(), body: JSON.stringify({ addressId: addr!.id }),
    }, env)
    expect(res.status).toBe(200)
    const body = await res.json() as { requestId: string; proposalIds: string[] }
    expect(body.proposalIds).toHaveLength(1)
    const [proposal] = await testDb.select().from(fulfillmentAddressChangeTasks)
    expect(proposal!.proposedDriverPayCents).toBe(700)
  })
})
