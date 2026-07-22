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
import { orderConversations, orderIncidentEvents, orderIncidents, orders, paymentOperations, payments } from '../src/db/schema'
import {
  arriveCustomer,
  openDeliveryAttempt,
  resolveContactWindowTimeout,
} from '../src/services/delivery-attempt-incident.service'
import { sendChannelMessage } from '../src/services/order-communication.service'
import { confirmOrderReturn } from '../src/services/return.service'

beforeAll(migrateTestDb)
beforeEach(truncateAll)
afterAll(closeTestDb)

async function makeOutForDelivery(paymentMethod: 'PIX_ONLINE' | 'CASH' = 'PIX_ONLINE') {
  const store = await createActiveStoreTestFixture({
    name: 'Loja', slug: `loja-${crypto.randomUUID().slice(0, 8)}`, category: 'RESTAURANTE', phone: '11999999999',
    city: 'São Paulo', addressText: 'Rua 1', lat: -23.5, lng: -46.6,
    owner: { name: 'Dono', email: `owner-${crypto.randomUUID()}@t.local` },
  })
  const customer = await createVerifiedTestUser({ name: 'Cliente', email: `c-${crypto.randomUUID()}@t.local`, role: 'CUSTOMER' })
  const driver = await createVerifiedTestUser({ name: 'Entregador', email: `d-${crypto.randomUUID()}@t.local`, role: 'DRIVER' })
  const [order] = await testDb.insert(orders).values({
    storeId: store.id, customerId: customer.id, driverId: driver.id, status: 'OUT_FOR_DELIVERY', fulfillment: 'DELIVERY',
    paymentMethod, subtotalCents: 2000, deliveryFeeCents: 500, totalCents: 2500, idempotencyKey: crypto.randomUUID(),
    addressText: 'Rua Cliente', addressLat: -23.5, addressLng: -46.6,
    driverAssignmentMode: 'GENERAL_POOL', driverAssignmentPayCents: 500,
  }).returning()
  return { store, customer, driver, order: order! }
}

const near = { lat: -23.5, lng: -46.6, accuracyM: 8, sampleTimestamp: new Date().toISOString() }
const far = { lat: -24.2, lng: -47.2, accuracyM: 8, sampleTimestamp: new Date().toISOString() }

describe('arriveCustomer', () => {
  it('accepts an in-range proof and fails closed out of range when enforced', async () => {
    const f = await makeOutForDelivery()
    await expect(arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'a1', enforced: true }))
      .resolves.toMatchObject({ accepted: true })
    const f2 = await makeOutForDelivery()
    await expect(arriveCustomer(testDb, { orderId: f2.order.id, driverUserId: f2.driver.id, location: far, requestId: 'a2', enforced: true }))
      .rejects.toMatchObject({ code: 'LOCATION_OUT_OF_RANGE' })
  })

  it('replays the same arrival and rejects an order without a geofence target', async () => {
    const f = await makeOutForDelivery()
    await arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'arrival-replay', enforced: true })
    await expect(arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: far, requestId: 'arrival-replay', enforced: true }))
      .resolves.toMatchObject({ accepted: true, replayed: true })

    const missing = await makeOutForDelivery()
    await testDb.update(orders).set({ addressLat: null, addressLng: null }).where(eq(orders.id, missing.order.id))
    await expect(arriveCustomer(testDb, { orderId: missing.order.id, driverUserId: missing.driver.id, location: near, requestId: 'arrival-no-target', enforced: true }))
      .rejects.toMatchObject({ code: 'LOCATION_REQUIRED' })
  })
})

describe('openDeliveryAttempt', () => {
  it('UNSAFE_DELIVERY after custody stops immediately, requires return with zero pay, and awaits ADMIN', async () => {
    const f = await makeOutForDelivery()
    await expect(openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', requestId: 'u1', appEnv: 'local' }))
      .rejects.toBeTruthy()
    const { incident } = await openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', note: 'cão bravo', requestId: 'u2', appEnv: 'local' })
    expect(incident.state).toBe('AWAITING_ADMIN')
    expect(incident.outcome).toBeNull()
    expect(incident.holdsStoreProceeds).toBe(true)
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnTotalPayCents).toBe(0)
    expect(order!.returnPendingAt).toBeTruthy()

    const replay = await openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', note: 'cão bravo', requestId: 'u2', appEnv: 'local' })
    expect(replay.incident.id).toBe(incident.id)
    await expect(openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY', note: 'outra situação', requestId: 'u2', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' })
  })

  it('UNSAFE_DELIVERY before custody releases without return, payment, or redispatch', async () => {
    const f = await makeOutForDelivery()
    await testDb.update(orders).set({ status: 'READY' }).where(eq(orders.id, f.order.id))
    const { incident } = await openDeliveryAttempt(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, reason: 'UNSAFE_DELIVERY',
      note: 'risco na retirada', requestId: 'unsafe-before-custody', appEnv: 'local',
    })
    expect(incident).toMatchObject({ state: 'AWAITING_ADMIN', outcome: null, holdsStoreProceeds: true })
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order).toMatchObject({ status: 'READY', driverId: null, returnPendingAt: null })
    expect(await testDb.select().from(paymentOperations)).toHaveLength(0)
  })

  it('REFUSED_PAYMENT requires cash tender + prior arrival, then fails and returns with no refund', async () => {
    const online = await makeOutForDelivery('PIX_ONLINE')
    await arriveCustomer(testDb, { orderId: online.order.id, driverUserId: online.driver.id, location: near, requestId: 'ar1', enforced: false })
    await expect(openDeliveryAttempt(testDb, { orderId: online.order.id, driverUserId: online.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp1', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'INCIDENT_NOT_ALLOWED' })

    const cash = await makeOutForDelivery('CASH')
    await expect(openDeliveryAttempt(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp2', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'LOCATION_REQUIRED' })
    await arriveCustomer(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, location: near, requestId: 'ar2', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, { orderId: cash.order.id, driverUserId: cash.driver.id, reason: 'REFUSED_PAYMENT', requestId: 'rp3', appEnv: 'local' })
    expect(incident.state).toBe('AWAITING_RETURN')
    expect(incident.outcome).toBeNull()
    const [order] = await testDb.select().from(orders).where(eq(orders.id, cash.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnTotalPayCents).toBeGreaterThan(0)
    expect(await testDb.select().from(paymentOperations)).toHaveLength(0)

    await confirmOrderReturn(testDb, cash.store.id, cash.order.id, cash.store.ownerUserId, 90)
    const [closed] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident.id))
    expect(closed).toMatchObject({ state: 'RESOLVED', outcome: 'RETURNED' })
  })

  it('CUSTOMER_UNAVAILABLE opens a contact window and never fails early; timeout fails + returns', async () => {
    const f = await makeOutForDelivery()
    await testDb.insert(payments).values({
      orderId: f.order.id, providerOrderId: `mp-${f.order.id}`, method: 'PIX',
      expectedAmountCents: f.order.totalCents, expectedCurrency: 'BRL', expectedCountry: 'BR',
      expectedApplicationId: 'app-test', expectedAccountId: 'account-test', expectedLiveMode: false,
      createIdempotencyKey: crypto.randomUUID(), status: 'APPROVED',
    })
    await expect(openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu1', appEnv: 'local' }))
      .rejects.toMatchObject({ code: 'LOCATION_REQUIRED' })
    await arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'ar3', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, { orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu2', appEnv: 'local' })
    expect(incident.state).toBe('CONTACT_WINDOW')
    expect(incident.currentDeadlineAt).toBeTruthy()
    const [midOrder] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(midOrder!.status).toBe('OUT_FOR_DELIVERY') // not failed early

    const resolved = await resolveContactWindowTimeout(testDb, incident.id)
    expect(resolved).toMatchObject({ state: 'AWAITING_RETURN', outcome: null })
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order!.status).toBe('DELIVERY_FAILED')
    expect(order!.returnPendingAt).toBeTruthy()
    expect(await testDb.select().from(paymentOperations)).toHaveLength(0)
    expect((await testDb.select().from(orderIncidentEvents).where(eq(orderIncidentEvents.incidentId, incident.id)))
      .some((event) => event.code === 'CONTACT_WINDOW_TIMEOUT')).toBe(true)

    await confirmOrderReturn(testDb, f.store.id, f.order.id, f.store.ownerUserId, 90)
    const [closed] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident.id))
    expect(closed).toMatchObject({ state: 'RESOLVED', outcome: 'RETURNED' })
  })

  it('customer response stops silence timeout; later return escalates instead of auto-refunding', async () => {
    const f = await makeOutForDelivery()
    await arriveCustomer(testDb, { orderId: f.order.id, driverUserId: f.driver.id, location: near, requestId: 'ar-response', enforced: false })
    const { incident } = await openDeliveryAttempt(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu-response', appEnv: 'local',
    })
    await testDb.insert(orderConversations).values({ orderId: f.order.id, kind: 'CUSTOMER_STORE' })
    await sendChannelMessage(testDb, { userId: f.customer.id, role: 'CUSTOMER', storeId: null }, f.order.id, 'CUSTOMER_STORE', {
      clientMessageId: crypto.randomUUID(), text: 'Estou chegando, pode aguardar?'
    }, new Date())
    const [responded] = await testDb.select().from(orderIncidents).where(eq(orderIncidents.id, incident.id))
    expect(responded?.state).toBe('OPEN')
    expect(responded?.currentDeadlineAt).toBeNull()

    const returned = await openDeliveryAttempt(testDb, {
      orderId: f.order.id, driverUserId: f.driver.id, reason: 'CUSTOMER_UNAVAILABLE', requestId: 'cu-after-response', appEnv: 'local',
    })
    expect(returned.incident.state).toBe('AWAITING_ADMIN')
    const [order] = await testDb.select().from(orders).where(eq(orders.id, f.order.id))
    expect(order?.status).toBe('DELIVERY_FAILED')
    expect(order?.returnPendingAt).toBeTruthy()
  })
})
