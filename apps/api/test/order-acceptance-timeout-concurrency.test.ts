import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq, inArray } from 'drizzle-orm'
import { orderEvents, orders } from '../src/db/schema'
import { cancelDueStoreAcceptanceOrders } from '../src/services/order-status.service'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestAccount, migrateTestDb, testDb, truncateAll } from './helpers/test-db'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

describe('store acceptance timeout claims', () => {
  it('cancels each due unbatched order once across concurrent workers', async () => {
    const store = await createActiveStoreTestFixture({ name: 'Timeout Store', slug: `timeout-${crypto.randomUUID()}`, category: 'PIZZARIA', phone: '44999999999', city: 'C', addressText: 'Rua', lat: -23, lng: -51, owner: { name: 'Owner', email: `owner-${crypto.randomUUID()}@test.local`, password: 'senha123' } })
    const customer = await createVerifiedTestAccount(testDb, { name: 'Customer', email: `customer-${crypto.randomUUID()}@test.local`, phone: '44999999999', password: 'senha123', role: 'CUSTOMER', acceptedTerms: true }, 'secret')
    const now = new Date()
    const inserted = await testDb.insert(orders).values(Array.from({ length: 4 }, (_, index) => ({
      storeId: store.id, customerId: customer.user.id, status: 'PENDING' as const,
      storeAcceptanceDeadlineAt: index < 3 ? new Date(now.getTime() - 1_000) : new Date(now.getTime() + 60_000),
      fulfillment: 'PICKUP' as const, paymentMethod: 'CASH' as const,
      subtotalCents: 1_000, totalCents: 1_000, idempotencyKey: crypto.randomUUID(),
    }))).returning({ id: orders.id })
    const [a, b] = await Promise.all([
      cancelDueStoreAcceptanceOrders(testDb, now, 2),
      cancelDueStoreAcceptanceOrders(testDb, now, 2),
    ])
    expect(a.cancelled + b.cancelled).toBe(3)
    expect((await testDb.select().from(orders).where(inArray(orders.id, inserted.slice(0, 3).map((row) => row.id)))).every((order) => order.status === 'CANCELLED')).toBe(true)
    expect((await testDb.select().from(orders).where(eq(orders.id, inserted[3]!.id)))[0]?.status).toBe('PENDING')
    const events = await testDb.select().from(orderEvents).where(inArray(orderEvents.orderId, inserted.slice(0, 3).map((row) => row.id)))
    expect(events.filter((event) => event.status === 'CANCELLED')).toHaveLength(3)
  })
})
