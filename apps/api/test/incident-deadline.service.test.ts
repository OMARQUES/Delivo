import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { orderIncidents, orders } from '../src/db/schema'
import { runIncidentDeadlines } from '../src/services/incident-deadline.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function incidentFixture() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `deadline-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `deadline-owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `deadline-customer-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE', subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    addressText: 'Rua Cliente', addressLat: -23.5, addressLng: -46.6,
  }).returning()
  return { store, customer, order: order! }
}

describe('incident deadline stage', () => {
  it('claims a due incident and escalates it, then does not process it again', async () => {
    const f = await incidentFixture()
    const now = new Date('2026-07-22T12:00:00.000Z')
    const [incident] = await testDb.insert(orderIncidents).values({
      orderId: f.order.id, storeId: f.store.id, customerId: f.customer.id, type: 'GOODS_DAMAGED_IN_TRANSIT',
      originRole: 'DRIVER', state: 'AWAITING_STORE', currentDeadlineAt: new Date(now.getTime() - 1),
    }).returning()
    const first = await runIncidentDeadlines(testDb, now, 10)
    expect(first.due).toBe(1)
    expect(first.escalated).toBe(1)
    const [updated] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident!.id))
    expect(updated?.state).toBe('AWAITING_ADMIN')
    expect(updated?.currentDeadlineAt).toBeNull()
    const second = await runIncidentDeadlines(testDb, now, 10)
    expect(second.due).toBe(0)
  })

  it('does not steal a live lease but retries an expired lease', async () => {
    const f = await incidentFixture()
    const now = new Date('2026-07-22T12:00:00.000Z')
    const [incident] = await testDb.insert(orderIncidents).values({
      orderId: f.order.id, storeId: f.store.id, customerId: f.customer.id, type: 'GOODS_DAMAGED_IN_TRANSIT',
      originRole: 'DRIVER', state: 'AWAITING_STORE', currentDeadlineAt: new Date(now.getTime() - 1),
      deadlineLeaseOwner: 'other-worker', deadlineLeasedUntil: new Date(now.getTime() + 60_000),
    }).returning()
    expect((await runIncidentDeadlines(testDb, now, 10)).due).toBe(0)
    await testDb.update(orderIncidents).set({ deadlineLeasedUntil: new Date(now.getTime() - 1) }).where(eq(orderIncidents.id, incident!.id))
    expect((await runIncidentDeadlines(testDb, now, 10)).escalated).toBe(1)
  })
})
