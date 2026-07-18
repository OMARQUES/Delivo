import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { orderEvents, orders, pushOutbox } from '../src/db/schema'
import { registerPushDevice } from '../src/push/device.service'
import { cancelOrder } from '../src/services/order-cancellation.service'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('canonical cancellation locks', () => {
  it('keeps replay idempotent with one event and one push row', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Lock Store', slug: `lock-${crypto.randomUUID()}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua', lat: -23, lng: -51, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const customer = await createVerifiedTestAccount(testDb, { name: 'Customer', email: `customer-${crypto.randomUUID()}@test.local`, phone: '44999999999', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'secret')
    await registerPushDevice(testDb, store.ownerUserId, 'STORE', { installationId: 'lock_store_01', client: 'STORE_WEB', fid: 'fid_lock_store_01' })
    const [order] = await testDb.insert(orders).values({
      storeId: store.id, customerId: customer.user.id, status: 'PENDING',
      storeAcceptanceDeadlineAt: new Date(Date.now() + 60_000), fulfillment: 'PICKUP',
      paymentMethod: 'CASH', subtotalCents: 1_000, totalCents: 1_000,
      idempotencyKey: crypto.randomUUID(),
    }).returning()
    const input = {
      orderId: order!.id, actor: { role: 'CUSTOMER' as const, id: customer.user.id },
      reasonCode: 'CUSTOMER_FAST' as const, expectedPolicy: 'CUSTOMER_DIRECT' as const,
      requestId: crypto.randomUUID(), now: new Date(),
    }
    const first = await cancelOrder(testDb, input)
    const replay = await cancelOrder(testDb, { ...input, requestId: crypto.randomUUID() })
    expect(first.changed).toBe(true)
    expect(replay).toMatchObject({ changed: false, pushOutboxIds: [] })
    expect((await testDb.select().from(orderEvents).where(eq(orderEvents.orderId, order!.id))).filter((event) => event.status === 'CANCELLED')).toHaveLength(1)
    expect(await testDb.select().from(pushOutbox).where(eq(pushOutbox.orderId, order!.id))).toHaveLength(1)
  })
})
