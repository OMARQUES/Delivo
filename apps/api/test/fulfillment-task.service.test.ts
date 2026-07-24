import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import {
  closeTestDb,
  createActiveStoreTestFixture,
  createVerifiedTestUser,
  migrateTestDb,
  testDb,
  truncateAll,
} from './helpers/test-db'
import { fulfillmentTaskItems, fulfillmentTasks, orderItems, orders } from '../src/db/schema'
import {
  createOriginalFulfillmentTask,
  releaseFulfillmentTasksForOrder,
} from '../src/services/fulfillment-task.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

let storeId: string
let customerId: string

beforeEach(async () => {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  storeId = store.id
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  customerId = customer.id
})

async function makeOrder(fulfillment: 'DELIVERY' | 'PICKUP') {
  const [order] = await testDb.insert(orders).values({
    storeId, customerId, fulfillment, paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: fulfillment === 'DELIVERY' ? 500 : null, totalCents: 2500,
    addressText: fulfillment === 'DELIVERY' ? 'Rua Cliente 10' : null,
    addressReference: fulfillment === 'DELIVERY' ? 'ap 2' : null,
    addressLat: fulfillment === 'DELIVERY' ? -23.44 : null,
    addressLng: fulfillment === 'DELIVERY' ? -46.55 : null,
    distanceKm: fulfillment === 'DELIVERY' ? 3.2 : null,
    idempotencyKey: crypto.randomUUID(),
  }).returning()
  const [item] = await testDb.insert(orderItems).values({
    orderId: order!.id, nameSnapshot: 'X-Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000,
  }).returning()
  return { order: order!, item: item! }
}

describe('createOriginalFulfillmentTask', () => {
  it('creates a PLANNED original task with the destination snapshot for a delivery, manifest frozen later', async () => {
    const { order } = await makeOrder('DELIVERY')
    const taskId = await createOriginalFulfillmentTask(testDb, order)

    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task).toMatchObject({
      orderId: order.id, storeId, customerId, origin: 'ORIGINAL', status: 'PLANNED', fulfillment: 'DELIVERY',
      destAddressText: 'Rua Cliente 10', destAddressReference: 'ap 2', destLat: -23.44, destLng: -46.55,
    })
    // Manifest is not frozen at checkout — order items are still amendable until READY.
    const manifest = await testDb.select().from(fulfillmentTaskItems).where(eq(fulfillmentTaskItems.taskId, taskId))
    expect(manifest).toHaveLength(0)
  })

  it('leaves the destination null for a counter pickup', async () => {
    const { order } = await makeOrder('PICKUP')
    const taskId = await createOriginalFulfillmentTask(testDb, order)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.id, taskId))
    expect(task).toMatchObject({ fulfillment: 'PICKUP', destAddressText: null, destLat: null, destLng: null })
  })
})

describe('releaseFulfillmentTasksForOrder', () => {
  it('releases PLANNED tasks to READY, freezes the manifest from final order items, and is idempotent', async () => {
    const { order, item } = await makeOrder('DELIVERY')
    await createOriginalFulfillmentTask(testDb, order)

    const releasedFirst = await releaseFulfillmentTasksForOrder(testDb, order.id)
    expect(releasedFirst).toBe(1)
    const [task] = await testDb.select().from(fulfillmentTasks).where(eq(fulfillmentTasks.orderId, order.id))
    expect(task!.status).toBe('READY')
    const manifest = await testDb.select().from(fulfillmentTaskItems).where(eq(fulfillmentTaskItems.taskId, task!.id))
    expect(manifest).toHaveLength(1)
    expect(manifest[0]).toMatchObject({ orderItemId: item.id, quantity: 2, nameSnapshot: 'X-Burger', unitValueCents: 1000 })

    const releasedSecond = await releaseFulfillmentTasksForOrder(testDb, order.id)
    expect(releasedSecond).toBe(0)
  })
})
