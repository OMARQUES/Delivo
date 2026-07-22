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
import { ledgerEntries, orderEvents, orders } from '../src/db/schema'
import { openDriverNoShow } from '../src/services/driver-no-show.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function makeReadyWithDriver(opts: { mode?: 'GENERAL_POOL' | 'SHIFT'; assignedMsAgo?: number; arrived?: boolean } = {}) {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver.id, status: 'READY', fulfillment: 'DELIVERY',
    paymentMethod: 'PIX_ONLINE', subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    driverAssignmentMode: opts.mode ?? 'GENERAL_POOL', driverAssignmentPayCents: 500,
    driverAssignedAt: new Date(Date.now() - (opts.assignedMsAgo ?? 600_000)),
    driverArrivedAt: opts.arrived ? new Date() : null,
  }).returning()
  return { store, customer, driver, order: order! }
}

describe('openDriverNoShow', () => {
  it('releases the Driver with zero pay after the window and records responsibility DRIVER', async () => {
    const f = await makeReadyWithDriver()
    const { incident, releasedDriverId } = await openDriverNoShow(testDb, { orderId: f.order.id, storeUserId: f.store.ownerUserId, requestId: 'ns1', appEnv: 'local' })
    expect(incident.outcome).toBe('RELEASED')
    expect(incident.responsibility).toBe('DRIVER')
    expect(releasedDriverId).toBe(f.driver.id)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.driverId).toBeNull()
    // Zero pay — no ledger entry for the released Driver.
    expect(await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))).toHaveLength(0)

    const replay = await openDriverNoShow(testDb, { orderId: f.order.id, storeUserId: f.store.ownerUserId, requestId: 'ns1', appEnv: 'local' })
    expect(replay.incident.id).toBe(incident.id)
  })

  it('rejects before the window, for a shift Driver, and after a valid arrival', async () => {
    const early = await makeReadyWithDriver({ assignedMsAgo: 1000 })
    await expect(openDriverNoShow(testDb, { orderId: early.order.id, storeUserId: early.store.ownerUserId, requestId: 'ns2', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'CONTACT_WINDOW_ACTIVE' })
    const shift = await makeReadyWithDriver({ mode: 'SHIFT' })
    await expect(openDriverNoShow(testDb, { orderId: shift.order.id, storeUserId: shift.store.ownerUserId, requestId: 'ns3', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
    const arrived = await makeReadyWithDriver({ arrived: true })
    await expect(openDriverNoShow(testDb, { orderId: arrived.order.id, storeUserId: arrived.store.ownerUserId, requestId: 'ns4', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })
  })

  it('starts the timeout at the later of assignment and READY', async () => {
    const f = await makeReadyWithDriver({ assignedMsAgo: 600_000 })
    await testDb.insert(orderEvents).values({
      orderId: f.order.id, status: 'READY', actorRole: 'STORE', actorId: f.store.ownerUserId,
      createdAt: new Date(Date.now() - 1_000), note: 'READY',
    })
    await expect(openDriverNoShow(testDb, {
      orderId: f.order.id, storeUserId: f.store.ownerUserId, requestId: 'ns-ready-later', appEnv: 'local',
    })).rejects.toMatchObject({ code: 'CONTACT_WINDOW_ACTIVE' })
  })
})
