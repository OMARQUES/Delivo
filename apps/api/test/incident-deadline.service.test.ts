import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { closeTestDb, createActiveStoreTestFixture, createVerifiedTestUser, migrateTestDb, testDb, truncateAll } from './helpers/test-db'
import { incidentFulfillmentOrders, incidentFulfillmentRuns, orderIncidents, orders } from '../src/db/schema'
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

  it('escalates an unaccepted rescue without cancelling the offer or fabricating custody', async () => {
    const f = await incidentFixture()
    const now = new Date('2026-07-22T12:00:00.000Z')
    const [incident] = await testDb.insert(orderIncidents).values({
      orderId: f.order.id, storeId: f.store.id, customerId: f.customer.id,
      type: 'DRIVER_CANNOT_CONTINUE', originRole: 'DRIVER', state: 'IN_CORRECTION',
    }).returning()
    const [run] = await testDb.insert(incidentFulfillmentRuns).values({
      incidentId: incident!.id, kind: 'RESCUE', storeId: f.store.id, status: 'PENDING',
      dispatchTarget: 'GENERAL', recoveryMode: 'RESCUE', payCents: 500,
      custodyGeneration: crypto.randomUUID(), businessKey: crypto.randomUUID(),
      offerDeadlineAt: new Date(now.getTime() - 1),
    }).returning()
    await testDb.insert(incidentFulfillmentOrders).values({
      runId: run!.id, orderId: f.order.id, incidentId: incident!.id,
      destAddressText: f.order.addressText, destLat: f.order.addressLat, destLng: f.order.addressLng,
    })
    await testDb.update(orders).set({ activeRecoveryRunId: run!.id, recoveryCustodyGeneration: run!.custodyGeneration }).where(eq(orders.id, f.order.id))

    const result = await runIncidentDeadlines(testDb, now, 10)
    expect(result.rescueEscalations).toBe(1)
    const [updatedIncident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident!.id))
    const [updatedRun] = await testDb.select().from(incidentFulfillmentRuns).where(eq(incidentFulfillmentRuns.id, run!.id))
    const [updatedOrder] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(updatedIncident!.state).toBe('AWAITING_ADMIN')
    expect(updatedRun!.status).toBe('PENDING')
    expect(updatedRun!.offerDeadlineAt).toBeNull()
    expect(updatedOrder!.status).toBe('OUT_FOR_DELIVERY')
    expect(updatedOrder!.driverId).toBe(f.order.driverId)
    expect(updatedOrder!.activeRecoveryRunId).toBe(run!.id)
    expect((await runIncidentDeadlines(testDb, now, 10)).rescueEscalations).toBe(0)
  })
})
