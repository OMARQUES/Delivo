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
import {
  incidentFulfillmentItems,
  incidentFulfillmentRuns,
  ledgerEntries,
  orderIncidents,
  orderItems,
  orders,
  stores,
} from '../src/db/schema'
import { openItemClaim, storeRespondClaim } from '../src/services/item-claim.service'
import {
  assignCorrectionRun,
  completeCorrectionRun,
  createCorrectionRun,
  failCorrectionRun,
  proactiveCorrection,
} from '../src/services/incident-fulfillment.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function setupInCorrection() {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  await testDb.update(stores).set({ deliveryFeeMode: 'DISTANCE', deliveryPerKmCents: 100, deliveryMinFeeCents: 300, deliveryMaxKm: 20 }).where(eq(stores.id, store.id))
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, status: 'DELIVERED', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
    subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    addressText: 'Rua Cliente', addressLat: -23.52, addressLng: -46.62,
    postDeliveryClaimDeadlineAt: new Date(Date.now() + 600_000), postDeliveryClaimWindowMinutes: 10,
  }).returning()
  const [item] = await testDb.insert(orderItems).values({ orderId: order!.id, nameSnapshot: 'Burger', quantity: 2, unitPriceCents: 1000, totalCents: 2000 }).returning()
  const { incident } = await openItemClaim(testDb, { orderId: order!.id, actorUserId: customer.id, type: 'ITEM_WRONG', preference: 'REDELIVERY', components: [{ kind: 'ITEM', orderItemId: item!.id, quantity: 1 }], requestId: 'claim-1', appEnv: 'local' })
  await storeRespondClaim(testDb, { orderId: order!.id, incidentId: incident.id, storeUserId: store.ownerUserId, decision: 'START_CORRECTION', requestId: 'resp-1' })
  return { store, customer, order: order!, item: item!, incidentId: incident.id }
}

describe('createCorrectionRun', () => {
  it('validates the manifest against the original snapshot and keeps one commercial order', async () => {
    const f = await setupInCorrection()
    await expect(createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: crypto.randomUUID(), quantity: 1 }], requestId: 'run-bad',
    })).rejects.toMatchObject({ code: 'CLAIM_COMPONENT_INVALID' })

    const run = await createCorrectionRun(testDb, {
      orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-1',
    })
    expect(run.kind).toBe('CORRECTIVE')
    expect(run.payCents).toBeGreaterThan(0)
    const items = await testDb.select().from(incidentFulfillmentItems).where(eq(incidentFulfillmentItems.runId, run.id))
    expect(items).toHaveLength(1)
    expect(items[0]!.nameSnapshot).toBe('Burger')
    // No synthetic customer order was created.
    expect(await testDb.select().from(orders)).toHaveLength(1)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBe(run.id)
  })

  it('freezes a second concurrent correction (recovery path frozen)', async () => {
    const f = await setupInCorrection()
    await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-a' })
    await expect(createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-b' }))
      .rejects.toMatchObject({ code: 'RECOVERY_PATH_FROZEN' })
  })
})

describe('correction completion and failure', () => {
  it('closes the incident REDELIVERED with a Store-funded fee on completion', async () => {
    const f = await setupInCorrection()
    const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-c' })
    await assignCorrectionRun(testDb, { runId: run.id, driverUserId: driver.id })
    await completeCorrectionRun(testDb, { runId: run.id })
    const [incident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(incident!.state).toBe('RESOLVED')
    expect(incident!.outcome).toBe('REDELIVERED')
    const ledger = await testDb.select().from(ledgerEntries).where(eq(ledgerEntries.orderId, f.order.id))
    const credit = ledger.find((l) => l.type === 'DRIVER_CORRECTION_DELIVERY_CREDIT')
    const debit = ledger.find((l) => l.type === 'STORE_CORRECTION_DELIVERY_DEBIT')
    expect(credit!.amountCents + debit!.amountCents).toBe(0)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBeNull()
  })

  it('keeps the incident open when a corrective leg fails', async () => {
    const f = await setupInCorrection()
    const run = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-d' })
    await failCorrectionRun(testDb, { runId: run.id })
    const [incident] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, f.incidentId))
    expect(incident!.closedAt).toBeNull()
    expect(incident!.state).toBe('IN_CORRECTION')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.activeRecoveryRunId).toBeNull()
    // Retry is allowed once the previous run cleared the recovery slot.
    const retry = await createCorrectionRun(testDb, { orderId: f.order.id, incidentId: f.incidentId, storeUserId: f.store.ownerUserId, pickupMode: 'STORE_PICKUP', dispatchTarget: 'GENERAL', manifest: [{ orderItemId: f.item.id, quantity: 1 }], requestId: 'run-e' })
    expect(retry.status).toBe('PENDING')
  })
})

describe('proactiveCorrection', () => {
  it('opens a Store-originated incident and run for an in-route order', async () => {
    const store = await createActiveStoreTestFixture({
      name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
      city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
      owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
    })
    await testDb.update(stores).set({ deliveryFeeMode: 'DISTANCE', deliveryPerKmCents: 100, deliveryMinFeeCents: 300, deliveryMaxKm: 20 }).where(eq(stores.id, store.id))
    const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
    const [order] = await testDb.insert(orders).values({
      storeId: store.id, customerId: customer.id, status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY', paymentMethod: 'PIX_ONLINE',
      subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
      addressText: 'Rua Cliente', addressLat: -23.52, addressLng: -46.62,
    }).returning()
    const [item] = await testDb.insert(orderItems).values({ orderId: order!.id, nameSnapshot: 'Pizza', quantity: 1, unitPriceCents: 2000, totalCents: 2000 }).returning()
    const { incident, run } = await proactiveCorrection(testDb, {
      orderId: order!.id, storeUserId: store.ownerUserId, type: 'ITEM_DAMAGED', pickupMode: 'STORE_PICKUP',
      dispatchTarget: 'GENERAL', manifest: [{ orderItemId: item!.id, quantity: 1 }], requestId: 'proactive-1',
    })
    expect(incident.originRole).toBe('STORE')
    expect(incident.state).toBe('IN_CORRECTION')
    expect(run.kind).toBe('CORRECTIVE')
  })
})
