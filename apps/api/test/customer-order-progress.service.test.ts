import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createActiveStoreTestFixture, createVerifiedTestUser, closeTestDb, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { fulfillmentTasks, orderItems, orders } from '../src/db/schema'
import { getCustomerOrder } from '../src/services/order.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('getCustomerOrder — task-derived progress (phase 10 read cutover)', () => {
  it('exposes fulfillmentProgress derived from the order tasks, without internal state', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
      city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
      owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
    })
    const customerId = (await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })).id
    const [order] = await testDb.insert(orders).values({
      storeId: store.id, customerId, fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, status: 'READY', idempotencyKey: crypto.randomUUID(),
    }).returning()
    await testDb.insert(orderItems).values({ orderId: order!.id, nameSnapshot: 'Item', quantity: 1, unitPriceCents: 2000, totalCents: 2000 })
    await testDb.insert(fulfillmentTasks).values({ orderId: order!.id, storeId: store.id, customerId, fulfillment: 'DELIVERY', origin: 'ORIGINAL', status: 'ACTIVE' })

    const view = await getCustomerOrder(testDb, customerId, order!.id)
    expect(view!.fulfillmentProgress!.progress).toBe('IN_PROGRESS')
    expect(view!.fulfillmentProgress!.deliveries).toHaveLength(1)
    // Generic card only — no internal job/incident/driver keys. selfConfirmAvailable is the
    // customer's own capability (self-confirm is unlocked per task), not internal vocabulary.
    expect(Object.keys(view!.fulfillmentProgress!.deliveries[0]!).sort())
      .toEqual(['fulfillment', 'id', 'selfConfirmAvailable', 'step'])
  })
})
